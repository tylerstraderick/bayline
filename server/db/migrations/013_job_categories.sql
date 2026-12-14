-- Job categories (shared/domain.ts JOB_CATEGORY_LABELS): a fixed list, set on every booking and estimate alongside
-- the free-text job type, so work and money can be grouped by the kind of job.
alter table bookings add column job_category text null
  check (job_category in ('servicing', 'mot', 'diagnostics', 'brakes', 'tyres', 'suspension', 'exhaust', 'clutch_gearbox', 'engine', 'electrical', 'air_con', 'bodywork', 'other'));
create index bookings_company_category on bookings(company_id, job_category);

-- Existing jobs get the category their job type suggests (the same rules as guessJobCategory(), in the same order;
-- server/test/job-categories.test.ts checks they match), and Other repairs when nothing matches.
update bookings set job_category =
  case
    when job_type ~* '(^|[^a-z])mot([^a-z]|$)' then 'mot'
    when job_type ~* 'air ?con|a/c|climate control|re-?gas' then 'air_con'
    when job_type ~* 'diagnos|fault|warning light|engine light|investigat|check light' then 'diagnostics'
    when job_type ~* 'servic|oil (and filter|change)' then 'servicing'
    when job_type ~* 'brake|(^|[^a-z])(pads?|discs?)([^a-z]|$)|caliper' then 'brakes'
    when job_type ~* 'tyre|tire|wheel|tracking|alignment|puncture|balanc' then 'tyres'
    when job_type ~* 'clutch|gearbox|gear box|transmission|flywheel' then 'clutch_gearbox'
    when job_type ~* 'exhaust|catalytic|(^|[^a-z])(cat|dpf)([^a-z]|$)|silencer|back box' then 'exhaust'
    when job_type ~* 'suspension|shock|spring|steering|track rod|wishbone|bush|ball joint|drop link' then 'suspension'
    when job_type ~* 'engine|timing|cam ?belt|head gasket|coolant|radiator|water pump|thermostat|turbo' then 'engine'
    when job_type ~* 'batter|alternator|starter|electric|bulb|light|wiring|fuse' then 'electrical'
    when job_type ~* 'body|dent|scratch|paint|bumper|windscreen|glass|mirror' then 'bodywork'
    else 'other'
  end
where job_category is null;

-- From now on every job has one; the server always sets it, the default only covers rows written by other tools.
alter table bookings alter column job_category set default 'other';
alter table bookings alter column job_category set not null;
