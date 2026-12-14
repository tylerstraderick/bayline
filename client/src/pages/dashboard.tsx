import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import type { DashboardGroup, DashboardResponse } from '../../../shared/api';
import { api } from '../api';
import { AppLayout } from '../components/AppLayout';
import { LoadError, Loading } from '../components/common';
import { timeOf } from '../format';
import { useSession } from '../session';

const JOB_LINKS: Record<DashboardGroup['link'], (id: number) => string> = {
  booking: (id) => `/bookings/${id}/edit`,
  'job-card': (id) => `/job-cards/${id}`,
  estimate: (id) => `/estimates/${id}`,
};

export function DashboardPage() {
  const { user } = useSession();
  const dashboard = useQuery({
    queryKey: ['dashboard'],
    queryFn: () => api.get<DashboardResponse>('/dashboard'),
    refetchInterval: 60_000,
  });

  return (
    <AppLayout title="Dashboard">
      {dashboard.isPending ? (
        <Loading />
      ) : dashboard.isError ? (
        <LoadError error={dashboard.error} />
      ) : (
        <DashboardContent data={dashboard.data} firstName={user.name.split(' ')[0] || 'there'} />
      )}
    </AppLayout>
  );
}

function DashboardContent({ data, firstName }: { data: DashboardResponse; firstName: string }) {
  return (
    <>
      <section className="dashboard-head">
        <div>
          <h2>
            Good {data.greeting}, {firstName}
          </h2>
          <p>Here is what needs attention across your workshop today.</p>
        </div>
        <Link className="primary button-link" to="/diary">
          Open workshop diary
        </Link>
      </section>
      <section className="metric-row">
        {data.stats.map((stat) => (
          <article key={stat.label}>
            <i className="metric-icon">+</i>
            <div>
              <span>{stat.label}</span>
              <strong>{stat.value}</strong>
              <small>{stat.caption}</small>
            </div>
          </article>
        ))}
      </section>
      <div className="dashboard-grid">
        <section className="panel operations">
          <header>
            <div>
              <h3>Today at a glance</h3>
              <p>Live workshop priorities and exceptions</p>
            </div>
            <span className="live-indicator">Live</span>
          </header>
          <div className="operations-grid">
            {data.groups.map((group) => (
              <article key={group.key} className={`operation-card ${group.tone}`}>
                <div className="operation-title">
                  <i />
                  <div>
                    <h4>{group.title}</h4>
                    <p>{group.description}</p>
                  </div>
                  <strong>{group.count}</strong>
                </div>
                {group.jobs.length ? (
                  <div className="operation-jobs">
                    {group.jobs.map((job) => (
                      <Link key={job.id} to={JOB_LINKS[group.link](job.id)}>
                        <span>
                          <b>{job.registration}</b>
                          {job.full_name}
                        </span>
                        <span>
                          {job.job_type}
                          <small>{job.starts_at ? timeOf(job.starts_at) : 'Not booked'}</small>
                        </span>
                        <em>›</em>
                      </Link>
                    ))}
                  </div>
                ) : (
                  <p className="operation-clear">Nothing needs attention</p>
                )}
              </article>
            ))}
          </div>
        </section>
        <aside className="dashboard-side">
          <section className="panel">
            <header>
              <div>
                <h3>Workshop capacity</h3>
                <p>Today's scheduled hours</p>
              </div>
            </header>
            <div className="capacity-ring">
              <strong>{data.capacityPercent}%</strong>
              <span>Booked today</span>
            </div>
          </section>
          <section className="panel availability">
            <header>
              <div>
                <h3>Last-minute availability</h3>
                <p>Space remaining today</p>
              </div>
              <Link to="/diary">View diary</Link>
            </header>
            <div className="availability-list">
              {data.availability.map((tech) => {
                const total = tech.daily_hours * 60;
                const free = Math.max(0, total - tech.booked_minutes);
                const used = total ? Math.min(100, Math.round((tech.booked_minutes / total) * 100)) : 100;
                const state = free >= 60 ? 'has-space' : free > 0 ? 'limited' : 'full';
                const label = free >= 60 ? `${(free / 60).toFixed(1)} hrs free` : free > 0 ? `${Math.round(free)} mins free` : 'Fully booked';
                return (
                  <Link key={tech.id} to="/diary">
                    <div>
                      <b>{tech.name}</b>
                      <span className={state}>{label}</span>
                    </div>
                    <i>
                      <em style={{ width: `${used}%` }} />
                    </i>
                  </Link>
                );
              })}
            </div>
          </section>
          <section className="panel quick">
            <header>
              <h3>Quick actions</h3>
            </header>
            <Link to="/diary">
              New booking <span>+</span>
            </Link>
            <Link to="/customers/new">
              Add customer <span>+</span>
            </Link>
            <Link to="/estimates/new">
              Create estimate <span>+</span>
            </Link>
          </section>
        </aside>
      </div>
    </>
  );
}
