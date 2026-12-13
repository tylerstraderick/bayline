import { db } from '../db';
import { HttpError } from './http';

/**
 * Enforces subscription plan limits before creating a technician ("mechanic") or vehicle.
 * Port of PHP require_company_capacity(): the subscription must be trialing/active and below the plan limit.
 */
export async function requireCompanyCapacity(companyId: number, resource: 'mechanic' | 'vehicle'): Promise<void> {
  const plan = await db()
    .selectFrom('company_subscriptions as s')
    .innerJoin('subscription_plans as p', 'p.id', 's.plan_id')
    .select(['p.mechanic_limit', 'p.vehicle_limit', 's.status'])
    .where('s.company_id', '=', companyId)
    .executeTakeFirst();

  if (!plan || !['trialing', 'active'].includes(plan.status)) {
    throw new HttpError(402, 'Your Bayline subscription is not active. Please contact support.');
  }

  const limit = resource === 'mechanic' ? plan.mechanic_limit : plan.vehicle_limit;
  const used =
    resource === 'mechanic'
      ? await db()
          .selectFrom('technicians')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where('company_id', '=', companyId)
          .where('is_active', '=', true)
          .executeTakeFirstOrThrow()
      : await db()
          .selectFrom('vehicles')
          .select((eb) => eb.fn.countAll<number>().as('count'))
          .where('company_id', '=', companyId)
          .executeTakeFirstOrThrow();

  if (Number(used.count) >= limit) {
    throw new HttpError(402, 'Your subscription limit has been reached. Ask the account owner to upgrade the plan.');
  }
}
