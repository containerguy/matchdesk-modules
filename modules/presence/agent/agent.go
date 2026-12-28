package main

import (
	"errors"
	"log"
	"os"
	"sync"
	"time"
)

const (
	reportInterval = 30 * time.Second
	versionEvery   = 6 * time.Hour
	// Installed games: sent when the list changes, otherwise at most every 6 hours; an older
	// server without the endpoint is asked again only once a day.
	installedEvery      = 6 * time.Hour
	installedRetryAfter = 24 * time.Hour
	// After a failed or discarded send: wait 5 min, doubling up to 6 h.
	installedBackoffMin = 5 * time.Minute
	installedBackoffMax = 6 * time.Hour
)

// Report is one detection run. Only Playing (title, launcher, app ID) and Steam are sent.
type Report struct {
	Host     string        `json:"host"`
	Time     time.Time     `json:"time"`
	Playing  []Detection   `json:"playing"`
	Launcher []string      `json:"launchersFound"`
	Steam    *SteamAccount `json:"steamAccount,omitempty"`
	// Installed is only used for PUT /agent/installed, never sent with the presence report.
	Installed []InstalledGame `json:"-"`
}

// Status is what the tray shows.
type Status struct {
	Connected     bool
	Rejected      bool // server no longer accepts the key: connect again on the website
	Paused        bool
	Server        string
	User          string
	Playing       []string
	LastError     string
	UpdateVersion string // newer agent available from Matchdesk
}

// Agent runs detection and reporting in the background; the tray only reads Status and
// calls the setters.
type Agent struct {
	dir      string
	onChange func(Status)

	mu          sync.Mutex
	cfg         Config
	cfgStamp    string // agent.json as last read or written by this process (see configStamp)
	status      Status
	lastVersion time.Time
	// last successful PUT /agent/installed (fingerprint and time) and when the server said 404
	installedSent   string
	installedAt     time.Time
	installedNotSup time.Time
	installedRetry  time.Time     // no new attempt before this time
	installedWait   time.Duration // current backoff

	wake chan struct{}
	stop chan struct{}
	done chan struct{}
}

func NewAgent(dir string, onChange func(Status)) *Agent {
	return &Agent{dir: dir, onChange: onChange, wake: make(chan struct{}, 1), stop: make(chan struct{}), done: make(chan struct{})}
}

// Reload reads the config again (after connecting from a second instance) and reports at once.
func (a *Agent) Reload() {
	a.load()
	a.poke()
}

func (a *Agent) load() {
	stamp := configStamp(a.dir)
	cfg, err := LoadConfig(a.dir)
	if err != nil {
		log.Printf("config: %v", err)
	}
	a.mu.Lock()
	a.cfg = cfg
	a.cfgStamp = stamp
	a.status = Status{}
	a.lastVersion = time.Time{}
	a.installedSent, a.installedAt, a.installedNotSup = "", time.Time{}, time.Time{}
	a.installedRetry, a.installedWait = time.Time{}, 0
	a.mu.Unlock()
}

func (a *Agent) poke() {
	select {
	case a.wake <- struct{}{}:
	default:
	}
}

func (a *Agent) Status() Status {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.snapshot()
}

func (a *Agent) snapshot() Status {
	s := a.status
	s.Connected = a.cfg.Connected()
	s.Paused = a.cfg.Paused
	s.Server = a.cfg.Server
	s.User = a.cfg.User
	return s
}

func (a *Agent) changed() {
	s := a.Status()
	if a.onChange != nil {
		a.onChange(s)
	}
}

func (a *Agent) SetPaused(paused bool) {
	a.mu.Lock()
	a.cfg.Paused = paused
	cfg := a.cfg
	if err := SaveConfig(a.dir, cfg); err != nil {
		log.Printf("config: %v", err)
	}
	a.cfgStamp = configStamp(a.dir)
	a.mu.Unlock()
	if paused && cfg.Connected() {
		_ = clearPresence(cfg.Server, cfg.Key())
	}
	a.poke()
	a.changed()
}

// Disconnect forgets server and key on this PC and removes the entry right away.
func (a *Agent) Disconnect() {
	a.mu.Lock()
	cfg := a.cfg
	a.cfg = Config{}
	a.status = Status{}
	a.mu.Unlock()
	if cfg.Connected() {
		_ = clearPresence(cfg.Server, cfg.Key())
	}
	a.mu.Lock()
	if err := os.Remove(configFile(a.dir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("config: %v", err)
	}
	a.cfgStamp = configStamp(a.dir)
	a.mu.Unlock()
	a.changed()
}

// Config returns server and key for actions like the update download.
func (a *Agent) Config() Config {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.cfg
}

// Run reports every 30 s until Stop. Paused or not connected: nothing is detected or sent.
func (a *Agent) Run() {
	defer close(a.done)
	a.load()
	for {
		a.tick()
		select {
		case <-a.stop:
			cfg := a.Config()
			if cfg.Connected() && !cfg.Paused {
				if err := clearPresence(cfg.Server, cfg.Key()); err != nil {
					log.Printf("clear: %v", err)
				}
			}
			return
		case <-a.wake:
		case <-time.After(reportInterval):
		}
	}
}

func (a *Agent) Stop() {
	close(a.stop)
	select {
	case <-a.done:
	case <-time.After(5 * time.Second):
	}
}

// reloadIfChanged reads agent.json again when another process (the instance started by the
// "Agent verbinden" link) wrote it. This also works if the reload signal got lost.
func (a *Agent) reloadIfChanged() {
	a.mu.Lock()
	changed := configStamp(a.dir) != a.cfgStamp
	a.mu.Unlock()
	if changed {
		log.Printf("config: agent.json geändert, neu geladen")
		a.load()
	}
}

func (a *Agent) tick() {
	a.reloadIfChanged()
	cfg := a.Config()
	if !cfg.Connected() || cfg.Paused {
		a.mu.Lock()
		a.status.Playing = nil
		a.mu.Unlock()
		a.changed()
		return
	}
	r := DetectOnce(loadKnown(a.dir), !cfg.NoSteamAccount)
	err := post(cfg.Server, cfg.Key(), r)

	a.mu.Lock()
	a.status.Playing = a.status.Playing[:0]
	for _, d := range r.Playing {
		a.status.Playing = append(a.status.Playing, d.Title)
	}
	a.status.Rejected = errors.Is(err, errRejected)
	a.status.LastError = ""
	if err != nil {
		a.status.LastError = err.Error()
		log.Printf("report: %v", err)
	}
	checkVersion := err == nil && time.Since(a.lastVersion) >= versionEvery
	if checkVersion {
		a.lastVersion = time.Now()
	}
	fingerprint := installedFingerprint(r.Installed)
	sendInstalled := err == nil && !cfg.NoLibrary && r.Installed != nil &&
		time.Since(a.installedNotSup) >= installedRetryAfter && !time.Now().Before(a.installedRetry) &&
		(fingerprint != a.installedSent || time.Since(a.installedAt) >= installedEvery)
	a.mu.Unlock()

	if sendInstalled {
		ierr := postInstalled(cfg.Server, cfg.Key(), r.Installed)
		a.mu.Lock()
		switch {
		case ierr == nil:
			a.installedSent, a.installedAt = fingerprint, time.Now()
			a.installedRetry, a.installedWait = time.Time{}, 0
		case errors.Is(ierr, errNotSupported):
			a.installedNotSup = time.Now()
		default:
			// Also errNotStored: matching is off; try again later in case it is switched on.
			if !errors.Is(ierr, errNotStored) {
				log.Printf("installed: %v", ierr)
			}
			a.installedWait = nextBackoff(a.installedWait)
			a.installedRetry = time.Now().Add(a.installedWait)
		}
		a.mu.Unlock()
	}

	if checkVersion {
		if latest, err := LatestVersion(cfg.Server, cfg.Key()); err == nil {
			a.mu.Lock()
			a.status.UpdateVersion = ""
			if NewerVersion(latest, version) {
				a.status.UpdateVersion = latest
			}
			a.mu.Unlock()
		}
	}
	a.changed()
}

func nextBackoff(current time.Duration) time.Duration {
	if current < installedBackoffMin {
		return installedBackoffMin
	}
	if next := current * 2; next < installedBackoffMax {
		return next
	}
	return installedBackoffMax
}

// DetectOnce runs one detection. withAccount adds the signed-in Steam account.
func DetectOnce(known []KnownExe, withAccount bool) Report {
	installed, launchers := InstalledGames()
	appID, steamNames := SteamRunningAppID(), map[string]string{}
	for _, g := range installed {
		if g.Launcher == "steam" {
			steamNames[g.AppID] = g.Title
		}
	}
	procs, err := Processes()
	if err != nil {
		log.Printf("process list: %v", err)
	}
	host, _ := os.Hostname()
	// A launcher found but no games: send an empty list so the server forgets old entries.
	// No launcher at all (nil): nothing to report.
	if installed == nil && len(launchers) > 0 {
		installed = []InstalledGame{}
	}
	r := Report{Host: host, Time: time.Now().UTC(), Playing: Detect(procs, installed, known, appID, steamNames), Launcher: launchers, Installed: installed}
	if withAccount {
		r.Steam = CurrentSteamAccount()
	}
	if r.Playing == nil {
		r.Playing = []Detection{}
	}
	return r
}
