package vpn

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const testToken = "test-vpn-token-0123456789abcdef"

func TestCheckToken(t *testing.T) {
	for _, tc := range []struct {
		name, token, relay string
		ok                 bool
	}{
		{"good", testToken, "relay-token", true},
		{"short", "short-token", "", false},
		{"bad characters", testToken + "/x", "", false},
		{"same as the relay's", testToken, testToken, false},
	} {
		if err := CheckToken(tc.token, tc.relay); (err == nil) != tc.ok {
			t.Errorf("%s: %v", tc.name, err)
		} else if err != nil && strings.Contains(err.Error(), tc.token) {
			t.Errorf("%s: the error shows the token", tc.name)
		}
	}
}

func TestAllowed(t *testing.T) {
	for ip, want := range map[string]bool{
		"1.1.1.1": true, "140.82.121.3": true, "2606:4700::1111": true, "172.32.0.1": true,
		"127.0.0.1": false, "10.0.0.5": false, "172.16.0.1": false, "192.168.1.1": false,
		"169.254.169.254": false, "100.64.0.1": false, "0.0.0.0": false, "224.0.0.1": false,
		"255.255.255.255": false, "::1": false, "::": false, "fe80::1": false, "fd00::1": false,
		"::ffff:127.0.0.1": false, "::ffff:169.254.169.254": false, "::ffff:1.1.1.1": true,
		"64:ff9b::a9fe:a9fe": false, "ff02::1": false,
	} {
		if got := allowed(netip.MustParseAddr(ip)); got != want {
			t.Errorf("allowed(%s) = %v", ip, got)
		}
	}
	if allowed(netip.Addr{}) {
		t.Error("the zero address is allowed")
	}
}

func TestRequestHost(t *testing.T) {
	for in, want := range map[string]string{
		"relay.example.com": "relay.example.com", "10.1.2.3:7881": "10.1.2.3", "[fd00::1]:7881": "fd00::1",
		"": "127.0.0.1", "evil\nPostUp = x": "127.0.0.1", "a b": "127.0.0.1",
	} {
		if got := requestHost(in); got != want {
			t.Errorf("requestHost(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestKeysAreStableAndDistinct(t *testing.T) {
	seen := map[string]string{}
	for _, token := range []string{testToken, testToken + "2"} {
		for n := 0; n <= Devices; n++ {
			role := "server"
			if n > 0 {
				role = deviceRole(n)
			}
			a, err := keyPair(token, role)
			if err != nil {
				t.Fatal(err)
			}
			b, _ := keyPair(token, role)
			if !a.Equal(b) {
				t.Errorf("%s: not stable", role)
			}
			k := hex.EncodeToString(a.Bytes())
			if other, dup := seen[k]; dup {
				t.Errorf("%s has the key of %s", role, other)
			}
			seen[k] = role
		}
	}
}

func TestStartRejects(t *testing.T) {
	for name, o := range map[string]Options{
		"short token": {Token: "short"},
		"bad dns":     {Token: testToken, DNS: "1.1.1.1\nPostUp = x"},
		"bad url":     {Token: testToken, PublicURL: "not a url"},
	} {
		if s, err := Start(o); err == nil {
			s.Close()
			t.Errorf("%s: started", name)
		}
	}
}

// toLoopback maps the documentation address 203.0.113.10 to this machine; the rest is refused.
func toLoopback(dst netip.AddrPort) (netip.AddrPort, bool) {
	if dst.Addr() != netip.MustParseAddr("203.0.113.10") {
		return dst, false
	}
	return netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), dst.Port()), true
}

func get(t *testing.T, h http.Handler, path string, into any) int {
	t.Helper()
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.Host = "127.0.0.1:7881"
	h.ServeHTTP(w, r)
	if got := w.Header().Get("Cache-Control"); got != "no-store" && w.Code == http.StatusOK {
		t.Errorf("%s: Cache-Control %q", path, got)
	}
	if err := json.Unmarshal(w.Body.Bytes(), into); err != nil {
		t.Fatalf("%s: %v in %q", path, err, w.Body)
	}
	return w.Code
}

// connect runs a real WireGuard client from the config file the relay hands out.
func connect(t *testing.T, config string) *netstack.Net {
	t.Helper()
	v := map[string]string{}
	for line := range strings.Lines(config) {
		if k, val, ok := strings.Cut(strings.TrimSpace(line), " = "); ok {
			v[k] = val
		}
	}
	unb64 := func(s string) string {
		b, err := base64.StdEncoding.DecodeString(s)
		if err != nil || len(b) != 32 {
			t.Fatalf("bad key in config: %v", err)
		}
		return hex.EncodeToString(b)
	}
	var addrs []netip.Addr
	for a := range strings.SplitSeq(v["Address"], ", ") {
		addrs = append(addrs, netip.MustParsePrefix(a).Addr())
	}
	tun, tnet, err := netstack.CreateNetTUN(addrs, nil, 1280)
	if err != nil {
		t.Fatal(err)
	}
	dev := device.NewDevice(tun, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	t.Cleanup(dev.Close)
	if err := dev.IpcSet("private_key=" + unb64(v["PrivateKey"]) + "\npublic_key=" + unb64(v["PublicKey"]) +
		"\nendpoint=" + v["Endpoint"] + "\nallowed_ip=0.0.0.0/0\nallowed_ip=::/0\n"); err != nil {
		t.Fatal(err)
	}
	if err := dev.Up(); err != nil {
		t.Fatal(err)
	}
	return tnet
}

func TestTunnel(t *testing.T) {
	big := bytes.Repeat([]byte("0123456789abcdef"), 1<<18) // 4 MiB
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Method == http.MethodPost {
			_, _ = w.Write(body)
			return
		}
		_, _ = w.Write(big)
	}))
	defer web.Close()
	webPort := netip.MustParseAddrPort(web.Listener.Addr().String()).Port()

	echo, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := echo.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			_, _ = echo.WriteToUDPAddrPort(append([]byte("echo "), buf[:n]...), from)
		}
	}()

	s, err := Start(Options{Token: testToken, route: toLoopback})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var status struct {
		Endpoint string
		Devices  []DeviceStatus
	}
	get(t, s.Handler(), "/v1/vpn", &status)
	if len(status.Devices) != Devices || status.Devices[1].ID != 2 || status.Devices[1].LastHandshake != 0 {
		t.Fatalf("status before a connection: %+v", status)
	}
	var dev struct{ Config string }
	if code := get(t, s.Handler(), "/v1/vpn/devices/2", &dev); code != http.StatusOK {
		t.Fatal(code)
	}
	if !strings.Contains(dev.Config, "Endpoint = "+status.Endpoint+"\n") {
		t.Fatalf("endpoint %s isn't in the config", status.Endpoint)
	}
	tnet := connect(t, dev.Config)

	client := &http.Client{Transport: &http.Transport{DialContext: tnet.DialContext}, Timeout: 30 * time.Second}
	base := "http://" + netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"), webPort).String()
	res, err := client.Get(base)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil || !bytes.Equal(got, big) {
		t.Fatalf("download: %d bytes, %v", len(got), err)
	}
	res, err = client.Post(base, "application/octet-stream", bytes.NewReader(big))
	if err != nil {
		t.Fatal(err)
	}
	got, err = io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil || !bytes.Equal(got, big) {
		t.Fatalf("upload: %d bytes back, %v", len(got), err)
	}

	udp, err := tnet.DialUDPAddrPort(netip.AddrPort{}, netip.AddrPortFrom(netip.MustParseAddr("203.0.113.10"),
		echo.LocalAddr().(*net.UDPAddr).AddrPort().Port()))
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	_ = udp.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := udp.Write([]byte("hi")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 64)
	if n, err := udp.Read(buf); err != nil || string(buf[:n]) != "echo hi" {
		t.Fatalf("udp: %q %v", buf[:n], err)
	}

	// A refused address is refused at once, not left hanging.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if c, err := tnet.DialContextTCPAddrPort(ctx, netip.MustParseAddrPort("169.254.169.254:80")); err == nil {
		c.Close()
		t.Error("reached the metadata address")
	} else if ctx.Err() != nil {
		t.Error("a blocked address hangs")
	}

	get(t, s.Handler(), "/v1/vpn", &status)
	if d := status.Devices[1]; d.LastHandshake == 0 || d.Sent < int64(len(big)) || d.Received < int64(len(big)) {
		t.Errorf("status after: %+v", d)
	}
	if status.Devices[0].LastHandshake != 0 {
		t.Error("device 1 never connected")
	}
}

func TestDeviceConfigErrorsAndPublicURL(t *testing.T) {
	s, err := Start(Options{Token: testToken, PublicURL: "https://relay.example.invalid"})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var body struct{ Config, Error string }
	for _, n := range []string{"0", "6", "x"} {
		if code := get(t, s.Handler(), "/v1/vpn/devices/"+n, &body); code != http.StatusNotFound {
			t.Errorf("device %s: %d", n, code)
		}
	}
	get(t, s.Handler(), "/v1/vpn/devices/1", &body)
	if !strings.Contains(body.Config, "Endpoint = relay.example.invalid:") || !strings.Contains(body.Config, "DNS = 1.1.1.1, 1.0.0.1\n") {
		t.Error("endpoint or DNS missing from the config")
	}
}
