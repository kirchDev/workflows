import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [directory, policyFile, matrix, base, head, attempt] =
  process.argv.slice(2);
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const sha = /^[a-f0-9]{40}$/;
const levels = ['none', 'note', 'warning', 'error'];
const alertLevels = new Map([
  ['all', 0],
  ['errors_and_warnings', 2],
  ['errors', 3],
  ['none', Infinity]
]);
const securityLevels = new Map([
  ['all', 0],
  ['medium_or_higher', 4],
  ['high_or_higher', 7],
  ['critical', 9],
  ['none', Infinity]
]);

function policy() {
  const rules = read(policyFile);
  const tools = rules
    .filter((rule) => rule.type === 'code_scanning')
    .flatMap((rule) => rule.parameters.code_scanning_tools)
    .filter((tool) => tool.tool === 'CodeQL');
  if (!tools.length)
    throw new Error(
      'No effective CodeQL policy for the merge group base branch.'
    );
  const alerts = tools.map((tool) => alertLevels.get(tool.alerts_threshold));
  const security = tools.map((tool) =>
    securityLevels.get(tool.security_alerts_threshold)
  );
  if ([...alerts, ...security].includes(undefined)) {
    throw new Error(
      'Unrecognized CodeQL severity threshold in the effective branch policy.'
    );
  }
  const alert = Math.min(...alerts);
  const score = Math.min(...security);
  if (
    alert > alertLevels.get('errors') ||
    score > securityLevels.get('high_or_higher')
  ) {
    throw new Error(
      'The effective CodeQL policy does not require errors and high-or-higher security alerts.'
    );
  }
  return { alert, score };
}

function scan(language, side, commit, threshold) {
  const path = join(
    directory,
    `merge-group-codeql-${attempt}-${side}-${language}`
  );
  const proof = read(join(path, 'proof.json'));
  if (
    proof.commit !== commit ||
    proof.language !== language ||
    !/^\d+\.\d+\.\d+$/.test(proof.version)
  ) {
    throw new Error(
      `The ${side} ${language} analysis does not prove the expected revision and CodeQL version.`
    );
  }
  const sarif = read(join(path, 'results.sarif'));
  const [run] = sarif.runs;
  const driver = run?.tool?.driver;
  const components = [driver, ...(run?.tool?.extensions ?? [])];
  const descriptors = components.flatMap((component) => component?.rules ?? []);
  const category = run?.automationDetails?.id?.replace(/\/$/, '');
  if (
    sarif.version !== '2.1.0' ||
    sarif.runs.length !== 1 ||
    !['CodeQL', 'CodeQL command-line toolchain'].includes(driver?.name) ||
    (driver.semanticVersion ?? driver.version) !== proof.version ||
    category !== `/language:${language}` ||
    descriptors.length === 0 ||
    !Array.isArray(run.results) ||
    !Array.isArray(run.invocations) ||
    run.invocations.length === 0 ||
    run.invocations.some(
      (invocation) => invocation?.executionSuccessful !== true
    )
  ) {
    throw new Error(
      `Incomplete CodeQL analysis for ${side} ${language} at ${commit}.`
    );
  }
  const provenance = run.versionControlProvenance ?? [];
  if (
    !Array.isArray(provenance) ||
    provenance.some((entry) => entry?.revisionId !== commit)
  ) {
    throw new Error(
      `The ${side} ${language} analysis names another revision than ${commit}.`
    );
  }
  const rules = new Map(descriptors.map((rule) => [rule.id, rule]));
  if (rules.size !== descriptors.length) {
    throw new Error(`Ambiguous rules in the ${side} ${language} analysis.`);
  }
  const findings = [];
  for (const result of run.results) {
    const rule = rules.get(result.ruleId);
    if (!rule)
      throw new Error(`Unknown rule in the ${side} ${language} analysis.`);
    const score = rule.properties?.['security-severity'];
    const level = levels.indexOf(
      result.level ?? rule.defaultConfiguration?.level ?? 'warning'
    );
    const security = score !== undefined;
    if (
      level < 0 ||
      (security &&
        (!/^(?:[0-9]|10)(?:\.\d+)?$/.test(score) || Number(score) > 10)) ||
      (!security && rule.properties?.tags?.includes('security'))
    ) {
      throw new Error(`Invalid severity in the ${side} ${language} analysis.`);
    }
    if (security ? Number(score) < threshold.score : level < threshold.alert)
      continue;

    const location = result.locations?.[0]?.physicalLocation?.artifactLocation;
    const file =
      location?.uri ?? run.artifacts?.[location?.index]?.location?.uri;
    const fingerprint = result.partialFingerprints?.primaryLocationLineHash;
    const message = result.message?.text ?? result.message?.markdown;
    if (!file || !fingerprint || typeof message !== 'string') {
      throw new Error(
        `A blocking finding cannot be attributed in the ${side} ${language} analysis.`
      );
    }
    findings.push({
      key: JSON.stringify([
        rule.id,
        file,
        fingerprint,
        message,
        security ? Number(score) : level
      ]),
      label: JSON.stringify([rule.id, file])
    });
  }
  const suite = components
    .filter((component) => component.rules?.length)
    .map((component) => [
      component.name,
      component.semanticVersion ?? component.version,
      component.rules
        .map((rule) => [
          rule.id,
          rule.defaultConfiguration?.enabled ?? true,
          rule.defaultConfiguration?.level,
          rule.properties?.['security-severity']
        ])
        .sort()
    ])
    .sort();
  return { version: proof.version, suite: JSON.stringify(suite), findings };
}

try {
  const languages = JSON.parse(matrix);
  if (
    !sha.test(base) ||
    !sha.test(head) ||
    base === head ||
    !/^[1-9]\d*$/.test(attempt) ||
    !Array.isArray(languages) ||
    !languages.length ||
    new Set(languages).size !== languages.length ||
    languages.some(
      (language) =>
        typeof language !== 'string' || !/^[a-z][a-z-]+$/.test(language)
    )
  ) {
    throw new Error(
      'Invalid CodeQL merge-group revisions, attempt or language matrix.'
    );
  }
  const threshold = policy();
  for (const language of languages) {
    const before = scan(language, 'base', base, threshold);
    const after = scan(language, 'head', head, threshold);
    if (before.version !== after.version || before.suite !== after.suite) {
      throw new Error(
        `Different CodeQL versions or rule suites for ${language}.`
      );
    }
    const baseline = new Map();
    for (const { key } of before.findings)
      baseline.set(key, (baseline.get(key) ?? 0) + 1);
    for (const { key, label } of after.findings) {
      const count = baseline.get(key) ?? 0;
      if (count === 0)
        throw new Error(
          `New CodeQL finding at ${head} for ${language}: ${label}`
        );
      baseline.set(key, count - 1);
    }
  }
  console.log(
    `CodeQL compared ${base} to ${head} for ${languages.join(', ')}.`
  );
} catch (error) {
  console.error(
    `::error::${String(error.message).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')}`
  );
  process.exitCode = 1;
}
