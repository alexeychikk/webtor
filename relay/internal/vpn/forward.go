package vpn

import (
	"context"
	"io"
	"net"
	"net/netip"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/adapters/gonet"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
	"gvisor.dev/gvisor/pkg/waiter"
)

const (
	dialTimeout = 10 * time.Second
	// udpIdle ends a UDP flow without packets; QUIC keeps its connections alive more often than that.
	udpIdle = 2 * time.Minute
	dnsIdle = 15 * time.Second
	// maxTCP and maxUDP bound the open flows of all devices together (memory and file descriptors).
	maxTCP = 2048
	maxUDP = 1024
)

// blocked are the networks a VPN device never reaches through the relay: the relay's own machine
// and network, and the cloud's metadata service (169.254.169.254), which hands out credentials.
var blocked = func() (ps []netip.Prefix) {
	for _, s := range []string{
		"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
		"192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/3",
		"::/96", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "fc00::/7", "fe80::/10", "fec0::/10", "ff00::/8",
	} {
		ps = append(ps, netip.MustParsePrefix(s))
	}
	return ps
}()

// allowed reports whether devices may connect to ip: public addresses only.
func allowed(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() {
		return false
	}
	for _, p := range blocked {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

// publicRoute is where a device's connection to dst goes: dst itself, if it is public.
func publicRoute(dst netip.AddrPort) (netip.AddrPort, bool) { return dst, allowed(dst.Addr()) }

// forwarder turns the stack's connections into ordinary ones from the relay's own address.
type forwarder struct {
	route func(netip.AddrPort) (netip.AddrPort, bool)
	// self holds the relay's own public addresses (see dialTCP).
	self     atomic.Pointer[map[netip.Addr]bool]
	tcp, udp atomic.Int64
	ctx      context.Context
}

func (f *forwarder) attach(t *stackTun) {
	tf := tcp.NewForwarder(t.stack, 0, 1024, f.handleTCP)
	t.stack.SetTransportProtocolHandler(tcp.ProtocolNumber, tf.HandlePacket)
	uf := udp.NewForwarder(t.stack, f.handleUDP)
	t.stack.SetTransportProtocolHandler(udp.ProtocolNumber, uf.HandlePacket)
}

// target is the address a device wants to reach: the "local" side of the stack's connection.
func target(a tcpip.Address, port uint16) netip.AddrPort {
	ip, _ := netip.AddrFromSlice(a.AsSlice())
	return netip.AddrPortFrom(ip.Unmap(), port)
}

// acquire counts a flow; false when max are open already.
func acquire(n *atomic.Int64, max int64) bool {
	if n.Add(1) > max {
		n.Add(-1)
		return false
	}
	return true
}

// handleTCP runs in its own goroutine per SYN. It connects first and accepts after, so the device
// sees a refused connection as refused.
func (f *forwarder) handleTCP(r *tcp.ForwarderRequest) {
	id := r.ID()
	dst, ok := f.route(target(id.LocalAddress, id.LocalPort))
	if !ok || !acquire(&f.tcp, maxTCP) {
		r.Complete(true)
		return
	}
	defer f.tcp.Add(-1)
	out, err := f.dialTCP(dst)
	if err != nil {
		r.Complete(true)
		return
	}
	defer out.Close()
	var wq waiter.Queue
	ep, terr := r.CreateEndpoint(&wq)
	if terr != nil {
		r.Complete(true)
		return
	}
	r.Complete(false)
	// A device that left (a phone out of coverage) must not hold its connections forever.
	ep.SocketOptions().SetKeepAlive(true)
	idle, interval := tcpip.KeepaliveIdleOption(2*time.Minute), tcpip.KeepaliveIntervalOption(30*time.Second)
	_ = ep.SetSockOpt(&idle)
	_ = ep.SetSockOpt(&interval)
	in := gonet.NewTCPConn(&wq, ep)
	defer in.Close()
	stop := context.AfterFunc(f.ctx, func() { in.Close(); out.Close() })
	defer stop()
	pipe(in, out)
}

// dialTCP connects to dst. The relay's own public address is tried on loopback first: many clouds
// (Oracle's included) don't route a VM's public address back to it, and the app streams from there
// while the VPN is on. Only 80 and 443, the relay's public web ports.
func (f *forwarder) dialTCP(dst netip.AddrPort) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(f.ctx, dialTimeout)
	defer cancel()
	var d net.Dialer
	if self := f.self.Load(); self != nil && (*self)[dst.Addr()] && (dst.Port() == 443 || dst.Port() == 80) {
		if c, err := d.DialContext(ctx, "tcp", "127.0.0.1:"+strconv.Itoa(int(dst.Port()))); err == nil {
			return c, nil
		}
	}
	return d.DialContext(ctx, "tcp", dst.String())
}

type halfCloser interface {
	net.Conn
	CloseWrite() error
}

// pipe copies both ways until both sides are done. A side that ends its stream only closes the
// other's write side; an error closes both.
func pipe(a, b net.Conn) {
	var wg sync.WaitGroup
	one := func(dst, src net.Conn) {
		defer wg.Done()
		_, err := io.Copy(dst, src)
		if hc, ok := dst.(halfCloser); ok && err == nil {
			_ = hc.CloseWrite()
			return
		}
		a.Close()
		b.Close()
	}
	wg.Add(2)
	go one(a, b)
	go one(b, a)
	wg.Wait()
}

// handleUDP is called on the stack's receive path for the first packet of a flow: it must not block.
func (f *forwarder) handleUDP(r *udp.ForwarderRequest) {
	id := r.ID()
	dst, ok := f.route(target(id.LocalAddress, id.LocalPort))
	if !ok || !acquire(&f.udp, maxUDP) {
		return
	}
	var wq waiter.Queue
	ep, terr := r.CreateEndpoint(&wq)
	if terr != nil {
		f.udp.Add(-1)
		return
	}
	in := gonet.NewUDPConn(&wq, ep)
	go func() {
		defer f.udp.Add(-1)
		defer in.Close()
		// Connecting a UDP socket sends nothing and doesn't wait.
		out, err := net.DialUDP("udp", nil, net.UDPAddrFromAddrPort(dst))
		if err != nil {
			return
		}
		defer out.Close()
		stop := context.AfterFunc(f.ctx, func() { in.Close(); out.Close() })
		defer stop()
		idle := udpIdle
		if dst.Port() == 53 {
			idle = dnsIdle
		}
		relayUDP(in, out, idle)
	}()
}

// relayUDP copies datagrams both ways until neither side sent one for idle.
func relayUDP(a, b net.Conn, idle time.Duration) {
	timer := time.AfterFunc(idle, func() { a.Close(); b.Close() })
	defer timer.Stop()
	var wg sync.WaitGroup
	one := func(dst, src net.Conn) {
		defer wg.Done()
		buf := make([]byte, 64<<10)
		for {
			n, err := src.Read(buf)
			if err != nil {
				a.Close()
				b.Close()
				return
			}
			timer.Reset(idle)
			// A datagram that can't be sent is lost, like on any network.
			_, _ = dst.Write(buf[:n])
		}
	}
	wg.Add(2)
	go one(a, b)
	go one(b, a)
	wg.Wait()
}
