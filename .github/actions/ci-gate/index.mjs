const needs = JSON.parse(process.env.INPUT_NEEDS);
if (needs?.plan?.result !== 'success') {
  throw new Error('The CI plan is missing or did not succeed');
}
const plan = JSON.parse(needs.plan.outputs.jobs);
if (
  !plan ||
  typeof plan !== 'object' ||
  Array.isArray(plan) ||
  Object.hasOwn(plan, 'plan') ||
  !Object.values(plan).includes(true)
) {
  throw new Error('Invalid or empty CI plan');
}

// Check both directions. A missing needs edge must fail even when the job
// would have been optional. A planned skip may run successfully instead.
const ids = new Set([...Object.keys(plan), ...Object.keys(needs)]);
ids.delete('plan');
for (const id of ids) {
  const required = plan[id];
  const result = needs[id]?.result;
  if (
    typeof required === 'boolean' &&
    (result === 'success' || (!required && result === 'skipped'))
  )
    continue;
  console.error(`::error::Check the plan and job result for ${id}`);
  process.exitCode = 1;
}
