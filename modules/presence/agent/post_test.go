package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestPostSendsOnlyGames(t *testing.T) {
	var gotPath, gotAuth, gotMethod string
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth, gotMethod = r.URL.Path, r.Header.Get("Authorization"), r.Method
		b, _ := io.ReadAll(r.Body)
		if len(b) > 0 {
			_ = json.Unmarshal(b, &body)
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()

	r := Report{Host: "DESKTOP-M4PJL0I", Launcher: []string{"steam"}, Playing: []Detection{
		{Title: "Counter-Strike 2", Launcher: "steam", AppID: "730", Source: "steam-registry"},
		{Title: "Battlefield™ 2042", Launcher: "ea", Exe: "bf2042.exe", Source: "install-dir"},
	}}
	if err := post(srv.URL+"/", "hm_at_x", r); err != nil {
		t.Fatal(err)
	}
	if gotPath != "/api/m/presence/game" || gotAuth != "Bearer hm_at_x" || gotMethod != http.MethodPost {
		t.Fatalf("request: %s %s %s", gotMethod, gotPath, gotAuth)
	}
	raw, _ := json.Marshal(body)
	want := `{"playing":[{"appId":"730","launcher":"steam","title":"Counter-Strike 2"},{"launcher":"ea","title":"Battlefield™ 2042"}]}`
	if string(raw) != want {
		t.Fatalf("body:\n got %s\nwant %s", raw, want)
	}

	if err := clearPresence(srv.URL, "hm_at_x"); err != nil || gotMethod != http.MethodDelete {
		t.Fatalf("clear: %v %s", err, gotMethod)
	}
}

func TestPostIncludesSteamAccount(t *testing.T) {
	var raw []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	r := Report{Steam: &SteamAccount{SteamID: "76561198000000001", PersonaName: "René"}}
	if err := post(srv.URL, "k", r); err != nil {
		t.Fatal(err)
	}
	want := `{"playing":[],"steamAccount":{"steamId":"76561198000000001","personaName":"René"}}`
	if string(raw) != want {
		t.Fatalf("body:\n got %s\nwant %s", raw, want)
	}
}

func TestPostInstalledSendsNoFolders(t *testing.T) {
	var gotPath, gotMethod string
	var raw []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotMethod = r.URL.Path, r.Method
		raw, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	games := []InstalledGame{
		{Title: "Counter-Strike 2", Launcher: "steam", AppID: "730", Dir: `C:\Steam\steamapps\common\Counter-Strike Global Offensive`},
		{Title: " ", Launcher: "gog"},
		{Title: "Battlefield 2042", Launcher: "ea", Dir: `D:\EA\BF2042`},
	}
	if err := postInstalled(srv.URL, "k", games); err != nil {
		t.Fatal(err)
	}
	if gotPath != "/api/m/presence/agent/installed" || gotMethod != http.MethodPut {
		t.Fatalf("request: %s %s", gotMethod, gotPath)
	}
	want := `{"installed":[{"title":"Counter-Strike 2","launcher":"steam","appId":"730"},{"title":"Battlefield 2042","launcher":"ea"}]}`
	if string(raw) != want {
		t.Fatalf("body:\n got %s\nwant %s", raw, want)
	}
}

func TestPostInstalledOlderServer(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()
	if err := postInstalled(srv.URL, "k", nil); err != errNotSupported {
		t.Fatalf("want errNotSupported, got %v", err)
	}
}

func TestInstalledFingerprintIgnoresOrder(t *testing.T) {
	a := []InstalledGame{{Title: "A", Launcher: "steam", AppID: "1"}, {Title: "B", Launcher: "ea"}}
	b := []InstalledGame{{Title: "B", Launcher: "ea"}, {Title: "A", Launcher: "steam", AppID: "1", Dir: "x"}}
	if installedFingerprint(a) != installedFingerprint(b) {
		t.Fatal("same games, different order: fingerprint must match")
	}
	if installedFingerprint(a) == installedFingerprint(a[:1]) {
		t.Fatal("fingerprint must change when a game is removed")
	}
}

func TestPostInstalledNotStored(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"stored":false}`))
	}))
	defer srv.Close()
	if err := postInstalled(srv.URL, "k", nil); err != errNotStored {
		t.Fatalf("want errNotStored, got %v", err)
	}
}

func TestNextBackoff(t *testing.T) {
	if nextBackoff(0) != installedBackoffMin || nextBackoff(installedBackoffMin) != 2*installedBackoffMin {
		t.Fatal("backoff must start at the minimum and double")
	}
	if nextBackoff(5*time.Hour) != installedBackoffMax {
		t.Fatal("backoff must stop at the maximum")
	}
}
