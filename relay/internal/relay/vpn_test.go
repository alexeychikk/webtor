package relay

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/anacrolix/torrent"
)

// The VPN's API answers only to the VPN token, the torrent API only to the relay token, and no log
// line holds either.
func TestVPNToken(t *testing.T) {
	cfg := torrent.NewDefaultClientConfig()
	cfg.ListenPort, cfg.NoDHT, cfg.DataDir = 0, true, t.TempDir()
	cl, err := torrent.NewClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer cl.Close()
	const relayToken, vpnToken = "relay-token-1", "vpn-token-0123456789abcdef"
	var logs bytes.Buffer
	var path string
	opts := Options{
		Token: relayToken, VPNToken: vpnToken,
		VPN: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			path = r.URL.Path
			http.Error(w, "vpn", http.StatusTeapot)
		}),
		App:    fstest.MapFS{"index.html": {Data: []byte("app")}},
		Logger: slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	if _, err := New(cl, Options{Token: relayToken, VPNToken: relayToken, VPN: opts.VPN}); err == nil {
		t.Error("the relay token works as the VPN token")
	}
	s, err := New(cl, opts)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	h := s.Handler()
	do := func(p string) (int, string, http.Header) {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, p, nil))
		b, _ := io.ReadAll(w.Body)
		return w.Code, string(b), w.Header()
	}
	code, _, header := do("/" + vpnToken + "/v1/vpn")
	if code != http.StatusTeapot || path != "/v1/vpn" || header.Get("Access-Control-Allow-Origin") != "*" {
		t.Errorf("VPN token: %d, path %q, %v", code, path, header)
	}
	path = ""
	for _, p := range []string{"/" + relayToken + "/v1/vpn", "/wrong/v1/vpn", "/" + vpnToken + "x/v1/vpn"} {
		if code, _, _ := do(p); code != http.StatusNotFound || path != "" {
			t.Errorf("%s: %d reached the VPN: %q", p, code, path)
		}
	}
	if _, body, _ := do("/" + relayToken + "/v1/info"); !strings.Contains(body, `"vpn":true`) {
		t.Errorf("info: %s", body)
	}
	if strings.Contains(logs.String(), vpnToken) || strings.Contains(logs.String(), relayToken) {
		t.Error("a token is in the logs")
	}
}
