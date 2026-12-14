// Demo data for local development (port of the PHP app's database/seed.sql), with bookings placed on "today".
//   npm run db:seed            -> seeds an empty database
//   npm run db:seed -- --reset -> wipes company data first
import { sql } from 'kysely';
import { hashPassword } from '../server/auth/password';
import { config } from '../server/config';
import { closeDb, db, pgPool } from '../server/db';
import { migrate } from '../server/db/migrate';
import { ensureJobCard } from '../server/lib/job-cards';
import { todayLocal } from '../server/lib/time';
import { DEFAULT_FIXED_HOURS, DEFAULT_ONBOARDING_TASKS, jobCategoryFor } from '../shared/domain';

async function main() {
  if (config().NODE_ENV === 'production') throw new Error('Refusing to seed demo data with NODE_ENV=production.');
  await migrate(pgPool());

  if (process.argv.includes('--reset')) {
    await sql`truncate companies, users, login_attempts, audit_log, user_sessions restart identity cascade`.execute(db());
  }
  const existing = await db().selectFrom('companies').select('id').executeTakeFirst();
  if (existing) {
    console.log('Database already has data. Use `npm run db:seed -- --reset` to start over.');
    return;
  }

  const email = (process.env.SEED_ADMIN_EMAIL ?? 'admin@bayline.local').toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD ?? 'bayline-dev-password';
  const today = todayLocal();
  const at = (time: string) => `${today} ${time}:00`;

  await db()
    .transaction()
    .execute(async (trx) => {
      const { id: companyId } = await trx
        .insertInto('companies')
        .values({ name: 'Bayline Garage', slug: 'bayline-garage' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const { id: userId } = await trx
        .insertInto('users')
        .values({ name: 'James Smith', email, password_hash: await hashPassword(password) })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx.insertInto('company_memberships').values({ company_id: companyId, user_id: userId, role: 'owner' }).execute();

      const plan = await trx.selectFrom('subscription_plans').select('id').where('name', '=', 'Professional').executeTakeFirstOrThrow();
      await trx
        .insertInto('company_subscriptions')
        .values({ company_id: companyId, plan_id: plan.id, status: 'trialing', current_period_end: new Date(Date.now() + 30 * 864e5) })
        .execute();

      const techs = await trx
        .insertInto('technicians')
        .values(
          [
            ['Dan Miles', 'blue'],
            ['Sarah Patel', 'green'],
            ['Tom Evans', 'orange'],
            ['Mike Robinson', 'blue'],
          ].map(([name, colour]) => ({ company_id: companyId, name, colour, daily_hours: 8 })),
        )
        .returning('id')
        .execute();
      // Working hours and a part-done onboarding checklist, as the onboarding form creates.
      await trx
        .insertInto('employee_fixed_hours')
        .values(techs.flatMap((tech) => DEFAULT_FIXED_HOURS.map((day) => ({ company_id: companyId, technician_id: tech.id, ...day }))))
        .execute();
      await trx
        .insertInto('employee_onboarding_tasks')
        .values(
          techs.flatMap((tech, person) =>
            DEFAULT_ONBOARDING_TASKS.map((task_name, index) => ({
              company_id: companyId,
              technician_id: tech.id,
              task_name,
              sort_order: (index + 1) * 10,
              completed_at: index < DEFAULT_ONBOARDING_TASKS.length - person ? new Date() : null,
            })),
          ),
        )
        .execute();

      const people = [
        ['Alex Johnson', 'alex.johnson@example.com', '07710 123456', 'AJ69 LXR', 'VW Golf', 36420],
        ['Priya Shah', 'priya@example.com', '07700 942103', 'VK20 YLM', 'Ford Fiesta', 28100],
        ['Tom Harris', 'tom@example.com', '07721 410882', 'MT18 XPU', 'Audi A3', 52500],
        ['Megan Wood', 'megan@example.com', '07811 285002', 'WM16 ZYF', 'Ford Focus', 68400],
        ['Nina Grant', 'nina@example.com', '07900 112221', 'FP21 XKD', 'BMW 1 Series', 19300],
        ['Imran Khan', 'imran@example.com', '07700 551310', 'LC67 UJZ', 'Nissan Qashqai', 61200],
        ['Amy Hughes', 'amy@example.com', '07700 115500', 'BD18 XTN', 'Mercedes A Class', 47800],
        ['Ben Cole', 'ben@example.com', '07900 446221', 'LL17 HHC', 'Ford Kuga', 55200],
      ] as const;
      const owners: { customer: number; vehicle: number }[] = [];
      for (const [full_name, emailAddress, phone, registration, make_model, mileage] of people) {
        const customer = await trx
          .insertInto('customers')
          .values({ company_id: companyId, full_name, email: emailAddress, phone })
          .returning('id')
          .executeTakeFirstOrThrow();
        const vehicle = await trx
          .insertInto('vehicles')
          .values({ company_id: companyId, customer_id: customer.id, registration, make_model, mileage })
          .returning('id')
          .executeTakeFirstOrThrow();
        owners.push({ customer: customer.id, vehicle: vehicle.id });
      }

      // [owner index, technician index, job, start, end, status, estimate, parts, notes]
      const bookings = [
        [1, 0, 'MOT test', '08:00', '09:30', 'confirmed', 54.85, 'not_required', 'Annual MOT'],
        [0, 0, 'Full service', '09:45', '11:15', 'confirmed', 189.95, 'ready', 'Check tyre pressures and wash'],
        [2, 0, 'Front brake pads', '11:30', '12:30', 'checked_in', 228.4, 'ready', 'Customer waiting'],
        [3, 0, 'Clutch replacement', '13:15', '14:45', 'confirmed', 648.0, 'awaiting', 'Parts due this morning'],
        [4, 1, 'Full service', '08:30', '10:00', 'confirmed', 214.9, 'ready', null],
        [5, 1, 'MOT test', '10:15', '11:15', 'confirmed', 54.85, 'not_required', null],
        [6, 2, 'Diagnostics', '08:00', '09:30', 'confirmed', 90.0, 'not_required', 'Engine management light'],
        [7, 2, 'Full service', '09:45', '11:15', 'confirmed', 199.95, 'ready', null],
        [0, 3, 'Air-con regas', '11:30', '12:30', 'confirmed', 79.0, 'not_required', null],
      ] as const;
      for (const [owner, tech, job_type, start, end, status, estimate_total, parts_status, notes] of bookings) {
        const booking = await trx
          .insertInto('bookings')
          .values({
            company_id: companyId,
            customer_id: owners[owner].customer,
            vehicle_id: owners[owner].vehicle,
            technician_id: techs[tech].id,
            job_type,
            job_category: jobCategoryFor(null, job_type),
            starts_at: at(start),
            ends_at: at(end),
            status,
            estimate_total,
            parts_status,
            notes,
            workflow_stage: status === 'checked_in' ? 'checked_in' : 'awaiting_arrival',
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await ensureJobCard(companyId, booking.id, trx);
        // One labour line per booking, VAT-inclusive total as in the PHP seed.
        await trx
          .insertInto('estimate_items')
          .values({ company_id: companyId, booking_id: booking.id, item_type: 'labour', description: job_type, quantity: 1, unit_price: Math.round((estimate_total / 1.2) * 100) / 100, vat_rate: 20 })
          .execute();
      }

      const suppliers = await trx
        .insertInto('suppliers')
        .values([
          { company_id: companyId, name: 'Euro Car Parts', email: 'trade@example.com', phone: '01234 100200', account_reference: 'BAY001' },
          { company_id: companyId, name: 'GSF Car Parts', email: 'sales@example.com', phone: '01234 200300', account_reference: 'BAY002' },
        ])
        .returning('id')
        .execute();
      await trx
        .insertInto('stock_items')
        .values([
          { company_id: companyId, supplier_id: suppliers[0].id, sku: 'OIL-5W30-5L', name: '5W-30 Engine Oil 5L', quantity: 8, reorder_level: 4, cost_price: 24.5, sale_price: 42, location: 'A-01' },
          { company_id: companyId, supplier_id: suppliers[0].id, sku: 'FLT-OIL-001', name: 'Oil Filter', quantity: 12, reorder_level: 5, cost_price: 4.2, sale_price: 11.5, location: 'B-12' },
          { company_id: companyId, supplier_id: suppliers[1].id, sku: 'PAD-F-002', name: 'Front Brake Pad Set', quantity: 2, reorder_level: 3, cost_price: 28, sale_price: 64, location: 'C-04' },
          { company_id: companyId, supplier_id: suppliers[1].id, sku: 'AIR-001', name: 'Air Filter', quantity: 6, reorder_level: 3, cost_price: 7.2, sale_price: 18, location: 'B-08' },
        ])
        .execute();
      // Opening stock is a movement, as when items are added in the app.
      await sql`insert into stock_movements (company_id, stock_item_id, movement_type, quantity, reference)
        select company_id, id, 'adjustment', quantity, 'Opening stock' from stock_items where company_id = ${companyId}`.execute(trx);

      await trx
        .insertInto('reminders')
        .values([
          { company_id: companyId, customer_id: owners[0].customer, vehicle_id: owners[0].vehicle, reminder_type: 'mot', due_date: sql<string>`current_date + 14`, message: 'MOT due soon' },
          { company_id: companyId, customer_id: owners[1].customer, vehicle_id: owners[1].vehicle, reminder_type: 'service', due_date: sql<string>`current_date + 30`, message: 'Annual service due' },
        ])
        .execute();
    });

  console.log(`Seeded demo company. Sign in as ${email} with the SEED_ADMIN_PASSWORD from .env (default in .env.example).`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
