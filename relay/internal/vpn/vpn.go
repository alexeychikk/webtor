// Package vpn is webtor-relay's optional VPN: a WireGuard server that runs entirely in this process
// (wireguard-go plus gVisor's TCP/IP stack), so it needs no root and works on every system. Devices
// browse from the relay's address. It has nothing to do with torrents and is off without its own
// token; every key derives from that token. See docs/decisions/0013-relay-vpn.md.
package vpn

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
)

const (
	// Devices is how many configs a relay hands out. Each one works on one device at a time.
	Devices = 5
	// DefaultPort is WireGuard's usual UDP port.
	DefaultPort = 51820
	// DefaultDNS are the resolvers in the configs; devices reach them through the tunnel.
	DefaultDNS = "1.1.1.1, 1.0.0.1"
)

// Options configure a Server.
type Options struct {
	// Token is the VPN's own secret (CheckToken). Required.
	Token string
	// Port is the UDP port; 0 picks a free one (tests).
	Port int
	// DNS goes into the configs as is.
	DNS string
	// PublicURL is the relay's -public-url; its host is the configs' endpoint. Empty: the host each
	// request came to.
	PublicURL string
	Logger    *slog.Logger

	// route replaces publicRoute (tests map public test addresses to loopback).
	route func(netip.AddrPort) (netip.AddrPort, bool)
}

// Server is a running VPN.
type Server struct {
	opts   Options
	dev    *device.Device
	host   string
	port   int
	cancel context.CancelFunc
}

// Start opens the UDP port and serves until Close.
func Start(opts Options) (*Server, error) {
	if err := CheckToken(opts.Token, ""); err != nil {
		return nil, err
	}
	if opts.DNS == "" {
		opts.DNS = DefaultDNS
	}
	if err := checkDNS(opts.DNS); err != nil {
		return nil, err
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.route == nil {
		opts.route = publicRoute
	}
	host := ""
	if opts.PublicURL != "" {
		u, err := url.Parse(opts.PublicURL)
		if err != nil || u.Hostname() == "" {
			return nil, fmt.Errorf("vpn: -public-url %q has no host", opts.PublicURL)
		}
		host = u.Hostname()
	}
	t, err := newStackTun()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	f := &forwarder{route: opts.route, ctx: ctx}
	f.attach(t)
	dev := device.NewDevice(t, conn.NewDefaultBind(), &device.Logger{
		Verbosef: device.DiscardLogf,
		// Debug: these are per packet (an unreachable device, a malformed datagram from a scanner).
		Errorf: func(format string, args ...any) { opts.Logger.Debug("vpn: " + fmt.Sprintf(format, args...)) },
	})
	fail := func(err error) (*Server, error) {
		cancel()
		dev.Close()
		return nil, err
	}
	cfg, err := uapiConfig(opts.Token, opts.Port)
	if err != nil {
		return fail(err)
	}
	// cfg holds private keys: never part of an error.
	if err := dev.IpcSet(cfg); err != nil {
		return fail(fmt.Errorf("vpn: configuring WireGuard: %w", err))
	}
	if err := dev.Up(); err != nil {
		return fail(fmt.Errorf("vpn: opening UDP port %d: %w", opts.Port, err))
	}
	s := &Server{opts: opts, dev: dev, host: host, port: opts.Port, cancel: cancel}
	st, err := s.state()
	if err != nil {
		return fail(err)
	}
	s.port = st.port
	if host != "" {
		go trackSelf(ctx, f, host)
	}
	return s, nil
}

// Port is the UDP port in use.
func (s *Server) Port() int { return s.port }

// Close ends every connection and the server.
func (s *Server) Close() {
	s.cancel()
	s.dev.Close()
}

// trackSelf keeps the forwarder's idea of the relay's own public addresses fresh.
func trackSelf(ctx context.Context, f *forwarder, host string) {
	for {
		wait := 10 * time.Minute
		if ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host); err == nil {
			self := map[netip.Addr]bool{}
			for _, ip := range ips {
				self[ip.Unmap()] = true
			}
			f.self.Store(&self)
		} else {
			wait = 30 * time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func checkDNS(s string) error {
	for part := range strings.SplitSeq(s, ",") {
		if _, err := netip.ParseAddr(strings.TrimSpace(part)); err != nil {
			return fmt.Errorf("vpn: -vpn-dns %q must be IP addresses separated by commas", s)
		}
	}
	return nil
}

// DeviceStatus is one device in GET /v1/vpn.
type DeviceStatus struct {
	ID int `json:"id"`
	// LastHandshake is in Unix seconds; 0 = never since the relay started. A connected device renews
	// it about every two minutes.
	LastHandshake int64 `json:"lastHandshake"`
	// Received and Sent are bytes from and to the device.
	Received int64 `json:"received"`
	Sent     int64 `json:"sent"`
}

type state struct {
	port    int
	devices []DeviceStatus
}

func (s *Server) state() (state, error) {
	raw, err := s.dev.IpcGet()
	if err != nil {
		return state{}, fmt.Errorf("vpn: reading WireGuard's state: %w", err)
	}
	ids := map[string]int{}
	for n := 1; n <= Devices; n++ {
		k, err := keyPair(s.opts.Token, deviceRole(n))
		if err != nil {
			return state{}, err
		}
		ids[hex.EncodeToString(k.PublicKey().Bytes())] = n
	}
	return parseState(raw, ids), nil
}

// parseState reads WireGuard's key=value state; ids maps public keys (hex) to device numbers.
func parseState(raw string, ids map[string]int) state {
	st := state{devices: make([]DeviceStatus, len(ids))}
	for i := range st.devices {
		st.devices[i].ID = i + 1
	}
	var cur *DeviceStatus
	for line := range strings.Lines(raw) {
		key, value, _ := strings.Cut(strings.TrimSpace(line), "=")
		if key == "public_key" {
			cur = nil
			if n, ok := ids[value]; ok {
				cur = &st.devices[n-1]
			}
			continue
		}
		num, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			continue
		}
		switch {
		case key == "listen_port":
			st.port = int(num)
		case cur == nil:
		case key == "last_handshake_time_sec":
			cur.LastHandshake = num
		case key == "rx_bytes":
			cur.Received = num
		case key == "tx_bytes":
			cur.Sent = num
		}
	}
	return st
}

// Handler serves the VPN's API. The caller checks the token and strips it from the path.
//
//	GET /v1/vpn               → {endpoint, now, devices: [{id, lastHandshake, received, sent}]}
//	GET /v1/vpn/devices/{n}   → {id, config}: the device's WireGuard config file
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/vpn", func(w http.ResponseWriter, r *http.Request) {
		st, err := s.state()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"endpoint": net.JoinHostPort(s.endpointHost(r), strconv.Itoa(s.port)),
			"now":      time.Now().Unix(), "devices": st.devices,
		})
	})
	mux.HandleFunc("GET /v1/vpn/devices/{n}", func(w http.ResponseWriter, r *http.Request) {
		n, err := strconv.Atoi(r.PathValue("n"))
		if err != nil || n < 1 || n > Devices {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": fmt.Sprintf("devices are 1 to %d", Devices)})
			return
		}
		cfg, err := deviceConfig(s.opts.Token, n, s.endpointHost(r), s.port, s.opts.DNS)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"id": n, "config": cfg})
	})
	return mux
}

// endpointHost is where devices reach the relay: -public-url's host, else the request's.
func (s *Server) endpointHost(r *http.Request) string {
	if s.host != "" {
		return s.host
	}
	return requestHost(r.Host)
}

// requestHost is a Host header without its port; anything that isn't a plain host name or address
// (it ends up in a config file) becomes 127.0.0.1.
func requestHost(hostport string) string {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if host == "" || strings.Trim(strings.ToLower(host), "abcdefghijklmnopqrstuvwxyz0123456789.-:") != "" {
		return "127.0.0.1"
	}
	return host
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
