import { useEffect, useState, type FormEvent } from "react";
import { Route, Switch, useLocation } from "wouter";
import { Menu } from "lucide-react";
import { API, auth, unauthorized } from "./lib/api";
import { sync } from "./lib/sync";
import { useStore } from "./lib/store";
import { Sidebar } from "./ui/Sidebar";
import { ChatPage } from "./ui/Chat";
import { MemoryPage } from "./ui/Memory";
import { TasksPage } from "./ui/Tasks";
import { StatsPage } from "./ui/Stats";
import { SettingsPage } from "./ui/Settings";
import symbol from "./symbol.svg";

export function App() {
  const [authed, setAuthed] = useState(!!auth.token);

  useEffect(() => {
    const off = () => { auth.clear(); sync.stop(); setAuthed(false); };
    unauthorized.addEventListener("401", off);
    return () => unauthorized.removeEventListener("401", off);
  }, []);

  useEffect(() => {
    if (!authed) return;
    sync.start();
    return () => sync.stop();
  }, [authed]);

  if (!authed) return <Login onDone={() => setAuthed(true)} />;
  return <Shell onLogout={() => { auth.clear(); sync.stop(); useStore.setState({ conversations: [], messages: {}, runs: {}, listLoaded: false }); setAuthed(false); }} />;
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    auth.set(token.trim());
    try {
      await API.config();
      onDone();
    } catch (err) {
      auth.clear();
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <div className="login-card">
        <img src={symbol} alt="" />
        <h1>Ardelva</h1>
        <p>输入服务端 AUTH_TOKENS 里配置的访问令牌</p>
        <form onSubmit={submit}>
          <input className="input" type="password" autoFocus autoComplete="current-password" placeholder="访问令牌"
            value={token} onChange={(e) => setToken(e.target.value)} />
          {error && <div className="error-text">{error}</div>}
          <button className="btn primary" disabled={!token.trim() || busy} style={{ height: 38 }}>
            {busy ? "正在验证…" : "进入"}
          </button>
        </form>
      </div>
    </div>
  );
}

function Shell({ onLogout }: { onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const [location] = useLocation();
  useEffect(() => setOpen(false), [location]);
  const menu = (
    <button className="icon-btn mobile-only" onClick={() => setOpen(true)} aria-label="打开侧边栏"><Menu size={18} /></button>
  );

  return (
    <div className="shell">
      <Sidebar open={open} />
      {open && <div className="scrim mobile-only" onClick={() => setOpen(false)} />}
      <main className="main">
        <Switch>
          <Route path="/memory"><MemoryPage menu={menu} /></Route>
          <Route path="/tasks"><TasksPage menu={menu} /></Route>
          <Route path="/stats"><StatsPage menu={menu} /></Route>
          <Route path="/settings"><SettingsPage menu={menu} onLogout={onLogout} /></Route>
          <Route path="/c/:id">{(p) => <ChatPage key={p.id} id={p.id.toUpperCase()} menu={menu} />}</Route>
          <Route><ChatPage key="new" menu={menu} /></Route>
        </Switch>
      </main>
    </div>
  );
}
