import type { QueryClient } from '@tanstack/react-query';
import { NavLink } from 'react-router';
import { ROLE_GROUPS } from '../../../shared/domain';
import { useSession } from '../session';

/** Owners and managers see HR records and change absences and the rota (PHP require_role(['owner','manager'])). */
export function useCanManageHr(): boolean {
  const { company } = useSession();
  return (ROLE_GROUPS.management as readonly string[]).includes(company.role);
}

/** HR section tabs (PHP layout.php's HR page-subnav). */
export function HrSubnav() {
  const className = ({ isActive }: { isActive: boolean }) => (isActive ? 'active' : '');
  return (
    <nav className="page-subnav" aria-label="HR sections">
      <NavLink to="/team" end className={className}>
        Employees
      </NavLink>
      <NavLink to="/team/absence" className={className}>
        Absence calendar
      </NavLink>
      <NavLink to="/team/rota" className={className}>
        Rota sheet
      </NavLink>
    </nav>
  );
}

/** Everything that shows who is working or off: the team, absence calendar, rota and diary. */
export function invalidateHr(queryClient: QueryClient): Promise<void> {
  return Promise.all(['team', 'absences', 'rota', 'diary', 'dashboard'].map((key) => queryClient.invalidateQueries({ queryKey: [key] }))).then(() => undefined);
}
