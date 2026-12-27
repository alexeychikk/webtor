package vpn

import (
	"context"
	"fmt"
	"os"
	"sync"

	"golang.zx2c4.com/wireguard/tun"
	"gvisor.dev/gvisor/pkg/buffer"
	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/header"
	"gvisor.dev/gvisor/pkg/tcpip/link/channel"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv4"
	"gvisor.dev/gvisor/pkg/tcpip/network/ipv6"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
	"gvisor.dev/gvisor/pkg/tcpip/transport/icmp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/tcp"
	"gvisor.dev/gvisor/pkg/tcpip/transport/udp"
)

const (
	nicID = 1
	// mtu fits every path (the IPv6 minimum), so no device needs path MTU discovery to work.
	mtu = 1280
)

// stackTun is WireGuard's "TUN device": a userspace TCP/IP stack instead of a kernel interface, so
// the relay needs no root, no kernel module and no NAT rules. The stack accepts packets for every
// address (promiscuous) and answers from them (spoofing); forward.go then relays the connections.
type stackTun struct {
	ep     *channel.Endpoint
	stack  *stack.Stack
	events chan tun.Event
	ctx    context.Context
	cancel context.CancelFunc
	close  sync.Once
}

func newStackTun() (*stackTun, error) {
	s := stack.New(stack.Options{
		NetworkProtocols:   []stack.NetworkProtocolFactory{ipv4.NewProtocol, ipv6.NewProtocol},
		TransportProtocols: []stack.TransportProtocolFactory{tcp.NewProtocol, udp.NewProtocol, icmp.NewProtocol4, icmp.NewProtocol6},
	})
	sack, moderate := tcpip.TCPSACKEnabled(true), tcpip.TCPModerateReceiveBufferOption(true)
	if err := s.SetTransportProtocolOption(tcp.ProtocolNumber, &sack); err != nil {
		return nil, fmt.Errorf("vpn: enabling SACK: %v", err)
	}
	if err := s.SetTransportProtocolOption(tcp.ProtocolNumber, &moderate); err != nil {
		return nil, fmt.Errorf("vpn: enabling receive buffer tuning: %v", err)
	}
	ep := channel.New(1024, mtu, "")
	if err := s.CreateNIC(nicID, ep); err != nil {
		return nil, fmt.Errorf("vpn: creating the network interface: %v", err)
	}
	if err := s.SetPromiscuousMode(nicID, true); err != nil {
		return nil, fmt.Errorf("vpn: promiscuous mode: %v", err)
	}
	if err := s.SetSpoofing(nicID, true); err != nil {
		return nil, fmt.Errorf("vpn: spoofing: %v", err)
	}
	s.SetRouteTable([]tcpip.Route{
		{Destination: header.IPv4EmptySubnet, NIC: nicID},
		{Destination: header.IPv6EmptySubnet, NIC: nicID},
	})
	t := &stackTun{ep: ep, stack: s, events: make(chan tun.Event, 1)}
	t.ctx, t.cancel = context.WithCancel(context.Background())
	t.events <- tun.EventUp
	return t, nil
}

func (t *stackTun) Name() (string, error)    { return "webtor-vpn", nil }
func (t *stackTun) File() *os.File           { return nil }
func (t *stackTun) Events() <-chan tun.Event { return t.events }
func (t *stackTun) MTU() (int, error)        { return mtu, nil }
func (t *stackTun) BatchSize() int           { return 1 }

// Read takes one packet from the stack for WireGuard to encrypt.
func (t *stackTun) Read(bufs [][]byte, sizes []int, offset int) (int, error) {
	pkt := t.ep.ReadContext(t.ctx)
	if pkt == nil {
		return 0, os.ErrClosed
	}
	defer pkt.DecRef()
	view := pkt.ToView()
	defer view.Release()
	n, err := view.Read(bufs[0][offset:])
	if err != nil {
		return 0, err
	}
	sizes[0] = n
	return 1, nil
}

// Write hands decrypted packets to the stack.
func (t *stackTun) Write(bufs [][]byte, offset int) (int, error) {
	for _, buf := range bufs {
		packet := buf[offset:]
		if len(packet) == 0 {
			continue
		}
		var proto tcpip.NetworkProtocolNumber
		switch packet[0] >> 4 {
		case 4:
			proto = header.IPv4ProtocolNumber
		case 6:
			proto = header.IPv6ProtocolNumber
		default:
			continue
		}
		pkt := stack.NewPacketBuffer(stack.PacketBufferOptions{Payload: buffer.MakeWithData(packet)})
		t.ep.InjectInbound(proto, pkt)
		pkt.DecRef()
	}
	return len(bufs), nil
}

func (t *stackTun) Close() error {
	t.close.Do(func() {
		t.cancel()
		t.ep.Close()
		t.stack.RemoveNIC(nicID)
		t.stack.Close()
		close(t.events)
	})
	return nil
}
