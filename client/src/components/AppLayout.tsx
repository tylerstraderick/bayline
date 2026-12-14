import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import type { HeaderSummary } from '../../../shared/api';
import { api } from '../api';
import { initials } from '../format';
import { fetchSession, SESSION_KEY, useSession } from '../session';
import { FlashOutlet } from './Flash';
import { NavIcon, type IconName } from './NavIcon';

const MAIN_NAV: { to: string; label: string; icon: IconName }[] = [
  { to: '/dashboard', label: 'Dashboard', icon: 'dashboard' },
  { to: '/diary', label: 'Workshop diary', icon: 'diary' },
  { to: '/workshop-board', label: 'Workshop status', icon: 'dashboard' },
  { to: '/customers', label: 'Customers', icon: 'customers' },
  { to: '/vehicles', label: 'Vehicles', icon: 'vehicles' },
  { to: '/estimates', label: 'Estimates', icon: 'estimates' },
  { to: '/invoices', label: 'Invoices', icon: 'estimates' },
  { to: '/stock', label: 'Parts & stock', icon: 'stock' },
];
/** Owner-only finance view (the API refuses other roles too). */
const OWNER_NAV: typeof MAIN_NAV = [{ to: '/money', label: 'Money', icon: 'money' }];

interface AppLayoutProps {
  title: string;
  /** Overrides which sidebar item is highlighted (defaults to matching the URL). */
  activeNav?: string;
  children: ReactNode;
}

/** Page chrome for signed-in pages (port of includes/layout.php app_start()/app_end()). */
export function AppLayout({ title, activeNav, children }: AppLayoutProps) {
  const { user, company } = useSession();
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.title = `${title} - ${company.name}`;
  }, [title, company.name]);

  useEffect(() => {
    setSidebarOpen(false);
    setAccountOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!accountOpen) return;
    const close = (event: MouseEvent) => {
      if (!accountRef.current?.contains(event.target as Node)) setAccountOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [accountOpen]);

  const header = useQuery({ queryKey: ['header'], queryFn: () => api.get<HeaderSummary>('/header') });

  const logout = useMutation({
    mutationFn: () => api.post('/auth/logout'),
    onSettled: async () => {
      // Forget all company data, then load the new anonymous session (and its fresh CSRF token).
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_KEY[0] });
      queryClient.setQueryData(SESSION_KEY, await fetchSession());
      navigate('/login', { replace: true });
    },
  });

  const isActive = (to: string) => (activeNav ? activeNav === to : location.pathname === to || location.pathname.startsWith(`${to}/`));

  return (
    <div className="app-page">
      <aside className={`sidebar${sidebarOpen ? ' open' : ''}`}>
        <div className="brand">
          Bay<span>line</span>
        </div>
        <div className="workspace-label">WORKSPACE</div>
        <nav>
          {[...MAIN_NAV, ...(company.role === 'owner' ? OWNER_NAV : [])].map((item) => (
            <Link key={item.to} className={isActive(item.to) ? 'active' : ''} to={item.to}>
              <NavIcon name={item.icon} />
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="nav-divider" />
        <nav className="sidebar-secondary">
          <NavLink className={isActive('/team') ? 'active' : ''} to="/team">
            <NavIcon name="team" />
            HR
          </NavLink>
          <NavLink className={isActive('/settings') ? 'active' : ''} to="/settings">
            <NavIcon name="settings" />
            Settings
          </NavLink>
        </nav>
        <div className="sidebar-secure">
          <b>Secure workspace</b>
          <small>Data isolated to {company.name}</small>
        </div>
      </aside>
      <main className="app-main">
        <header>
          <button className="mobile-menu" aria-label="Open navigation" onClick={() => setSidebarOpen((open) => !open)}>
            Menu
          </button>
          <div className="page-title">
            <h1>{title}</h1>
            <small>{company.name}</small>
          </div>
          <SearchBox />
          <Link className="notification" to="/reminders" aria-label="Notifications">
            Bell<b>{header.data?.pendingReminders ?? 0}</b>
          </Link>
          <div className="account-menu" ref={accountRef}>
            <button className="account-trigger" aria-haspopup="true" aria-expanded={accountOpen} onClick={() => setAccountOpen((open) => !open)}>
              <i>{initials(user.name)}</i>
              <span>
                <b>{user.name}</b>
                <small>
                  {company.role.charAt(0).toUpperCase() + company.role.slice(1)} - {company.name}
                </small>
              </span>
            </button>
            <div className={`account-dropdown${accountOpen ? ' open' : ''}`}>
              <div className="signed-in">
                <b>{user.name}</b>
                <small>Signed in securely</small>
              </div>
              <Link to="/settings">Company settings</Link>
              <Link to="/profile">My profile</Link>
              <hr />
              <button className="logout" disabled={logout.isPending} onClick={() => logout.mutate()}>
                Sign out
              </button>
            </div>
          </div>
        </header>
        <FlashOutlet />
        {children}
      </main>
    </div>
  );
}

function SearchBox() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);

  // Ctrl/Cmd+K focuses the global search, as the shortcut hint promises.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <form
      className="global-search"
      role="search"
      onSubmit={(event) => {
        event.preventDefault();
        const q = new FormData(event.currentTarget).get('q')?.toString().trim() ?? '';
        navigate(`/search?q=${encodeURIComponent(q)}`);
      }}
    >
      <span>Search</span>
      <input ref={inputRef} name="q" placeholder="Customer, vehicle or registration" aria-label="Global search" />
      <kbd>Ctrl K</kbd>
    </form>
  );
}
