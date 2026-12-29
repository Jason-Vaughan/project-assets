#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// Named import (not default): newer js-yaml ESM builds dropped the default export,
// which broke the collector on a fresh CI install. `load` is a stable named export
// across all js-yaml v4 builds, so this is version-resilient.
import { load as yamlLoad } from 'js-yaml';

import { coreStats, countFixCommits, countLinesRefactored, countLinesAuthored } from './lib/git-stats.mjs';
import { fetchMergedPRCount } from './lib/github-prs.mjs';
import { fetchLatestReleaseInfo } from './lib/github-release.mjs';
import { aggregateTokens } from './lib/tokens.mjs';
import tangleclaw from './counters/tangleclaw.mjs';
import tilt from './counters/tilt.mjs';

const CUSTOM_COUNTERS = { tangleclaw, tilt };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const arg = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const onlyRepo = arg('--repo'); // Jason-Vaughan/foo or just foo
const localPath = arg('--local-path');
const dryRun = args.includes('--dry-run');
const owner = arg('--owner') || 'Jason-Vaughan';

const cfg = yamlLoad(fs.readFileSync(path.join(REPO_ROOT, 'projects.yml'), 'utf8'));
const defaultLoc = cfg.defaultLoc || {
  include: ['*.js', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.jsx', '*.py', '*.html', '*.css', '*.scss', '*.go', '*.rs', '*.sh', '*.sql', '*.md'],
  exclude: ['node_modules', '.next', 'dist', 'build', 'coverage', '.min.', '__pycache__', '.venv', 'venv', 'site-packages', '.pytest_cache', 'egg-info'],
};
const excludeSet = new Set((cfg.exclude || []).map((s) => s.toLowerCase()));
const includeForkSet = new Set((cfg.includeForks || []).map((s) => s.toLowerCase()));
const slugMap = Object.fromEntries(
  Object.entries(cfg.slugs || {}).map(([k, v]) => [k.toLowerCase(), v]),
);
const overrides = Object.fromEntries(
  Object.entries(cfg.overrides || {}).map(([k, v]) => [k.toLowerCase(), v]),
);

function defaultSlug(repoName) {
  return repoName.toLowerCase();
}

function applyOverride(repoName, defaultBranch) {
  const ov = overrides[repoName.toLowerCase()] || {};
  return {
    loc: ov.loc || defaultLoc,
    counters: ov.counters || [],
    branch: ov.branch || defaultBranch,
    remoteStats: ov.remoteStats || null,
    fixedFields: ov.fixedFields || null,
  };
}

async function discoverRepos() {
  if (onlyRepo && localPath) {
    // Single-repo local smoke test — synthesize one entry.
    const repoName = onlyRepo.includes('/') ? onlyRepo.split('/')[1] : onlyRepo;
    return [
      {
        name: repoName,
        full_name: onlyRepo.includes('/') ? onlyRepo : `${owner}/${repoName}`,
        private: false,
        archived: false,
        fork: false,
        default_branch: 'main',
      },
    ];
  }

  const token = process.env.STATS_COLLECTOR_TOKEN || process.env.GITHUB_TOKEN;
  const headers = { 'User-Agent': 'collect-stats', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const repos = [];
  // Authenticated /user/repos returns repos the token can see (owned + collab).
  // Filter to owner-matching ones below.
  const useUserEndpoint = !!token;
  let url = useUserEndpoint
    ? `https://api.github.com/user/repos?per_page=100&affiliation=owner&sort=pushed`
    : `https://api.github.com/users/${owner}/repos?per_page=100&sort=pushed`;
  while (url) {
    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
    }
    const page = await res.json();
    for (const r of page) {
      if (r.owner?.login?.toLowerCase() !== owner.toLowerCase()) continue;
      repos.push(r);
    }
    const link = res.headers.get('link') || '';
    const next = link.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : null;
  }
  return repos;
}

function shouldInclude(r) {
  if (excludeSet.has(r.name.toLowerCase())) return { ok: false, reason: 'in exclude list' };
  if (r.fork && !includeForkSet.has(r.name.toLowerCase()))
    return { ok: false, reason: 'fork' };
  if (r.disabled) return { ok: false, reason: 'disabled' };
  if (r.size === 0) return { ok: false, reason: 'empty repo' };
  return { ok: true };
}

const LANGUAGE_THRESHOLD_PCT = 5;

async function fetchLanguages(fullName) {
  const token = process.env.STATS_COLLECTOR_TOKEN || process.env.GITHUB_TOKEN;
  const headers = { 'User-Agent': 'collect-stats', Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await fetch(`https://api.github.com/repos/${fullName}/languages`, { headers });
    if (!res.ok) return null;
    const raw = await res.json();
    const total = Object.values(raw).reduce((a, b) => a + b, 0);
    if (total === 0) return [];
    return Object.entries(raw)
      .map(([name, bytes]) => ({ name, bytes, percent: Math.round((bytes / total) * 100) }))
      .filter((l) => l.percent >= LANGUAGE_THRESHOLD_PCT)
      .sort((a, b) => b.bytes - a.bytes);
  } catch (e) {
    console.warn(`[${fullName}] languages fetch failed:`, e.message);
    return null;
  }
}

async function fetchContributions(username, token) {
  if (!token) {
    console.warn(`[contributions] no GitHub token; skipping contributions count`);
    return null;
  }
  const currentYear = new Date().getFullYear();
  const years = [];
  for (let y = 2025; y <= currentYear; y++) {
    years.push(y);
  }

  const fetchYear = async (y) => {
    const from = `${y}-01-01T00:00:00Z`;
    const to = `${y}-12-31T23:59:59Z`;
    const query = `
      query($login: String!, $from: DateTime!, $to: DateTime!) {
        user(login: $login) {
          contributionsCollection(from: $from, to: $to) {
            contributionCalendar {
              totalContributions
            }
          }
        }
      }
    `;
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: {
        'User-Agent': 'collect-stats',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query, variables: { login: username, from, to } }),
    });
    if (!res.ok) {
      throw new Error(`GraphQL API failed: ${res.status}`);
    }
    const data = await res.json();
    if (data.errors) {
      throw new Error(`GraphQL errors: ${JSON.stringify(data.errors)}`);
    }
    return data?.data?.user?.contributionsCollection?.contributionCalendar?.totalContributions || 0;
  };

  try {
    const counts = await Promise.all(years.map(y => fetchYear(y)));
    const breakdown = {};
    let total = 0;
    years.forEach((y, i) => {
      breakdown[y] = counts[i];
      total += counts[i];
    });

    return {
      total,
      currentYear: breakdown[currentYear] || 0,
      breakdown,
    };
  } catch (err) {
    console.warn(`[contributions] failed to fetch contributions: ${err.message}`);
    return null;
  }
}


async function main() {
  const manifestPath = path.join(REPO_ROOT, '_collect-meta.json');
  let prevOkCount = 0;
  let prevLoc = 0;
  if (fs.existsSync(manifestPath)) {
    try {
      const prevMeta = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      prevOkCount = prevMeta.okCount || 0;
      if (prevMeta.projects) {
        prevLoc = Object.values(prevMeta.projects)
          .filter((p) => p.ok && p.stats)
          .reduce((sum, p) => sum + (p.stats.loc || 0), 0);
      }
    } catch (e) {
      console.warn('Could not read previous _collect-meta.json for drop guard:', e.message);
    }
  }

  const allRepos = await discoverRepos();
  const filtered = onlyRepo
    ? allRepos.filter((r) => r.name.toLowerCase() === (onlyRepo.split('/').pop()).toLowerCase())
    : allRepos.filter((r) => shouldInclude(r).ok);

  console.log(
    `Discovered ${allRepos.length} repos; ${filtered.length} eligible after filters.`,
  );

  if (dryRun) {
    for (const r of filtered) console.log(`  - ${r.full_name} (default branch ${r.default_branch})`);
    process.exit(0);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-stats-'));
  const meta = {
    runStartedAt: new Date().toISOString(),
    owner,
    discoveredCount: allRepos.length,
    eligibleCount: filtered.length,
    projects: {},
  };
  let okCount = 0;

  for (const r of filtered) {
    const slug = slugMap[r.name.toLowerCase()] || defaultSlug(r.name);
    const { loc, counters, branch, remoteStats, fixedFields } = applyOverride(r.name, r.default_branch);
    const sourceLabel = remoteStats ? `remote=${remoteStats}` : `${branch}`;
    const branchNote = !remoteStats && branch !== r.default_branch ? ` [override branch=${branch}]` : '';
    const banner = `\n=== [${slug}] ${r.full_name}@${sourceLabel} (private=${r.private})${r.archived ? ' [archived]' : ''}${branchNote} ===`;
    console.log(banner);

    let workDir;
    let source = 'git';
    try {
      let stats;
      if (remoteStats) {
        source = 'remote';
        console.log(`[${slug}] fetching remote stats from ${remoteStats}`);
        const res = await fetch(remoteStats, { headers: { 'User-Agent': 'collect-stats' } });
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${remoteStats}`);
        stats = await res.json();
      } else {
        if (localPath && filtered.length === 1) {
          workDir = path.resolve(localPath);
          console.log(`[${slug}] using local path ${workDir}`);
        } else {
          workDir = path.join(tmpRoot, r.name);
          const token = process.env.STATS_COLLECTOR_TOKEN;
          const url = r.private
            ? `https://x-access-token:${token}@github.com/${r.full_name}.git`
            : `https://github.com/${r.full_name}.git`;
          if (r.private && !token) {
            throw new Error('STATS_COLLECTOR_TOKEN not set; cannot clone private repo');
          }
          // Full clone (no --depth) — countFixCommits walks the entire history
          // via `git log --grep`, so a shallow clone would silently undercount.
          execSync(
            `git clone --branch ${branch} --no-single-branch ${url} ${workDir}`,
            { stdio: 'inherit' },
          );
        }

        stats = { ...coreStats(workDir, loc) };

        for (const counterName of counters) {
          const counter = CUSTOM_COUNTERS[counterName];
          if (!counter) {
            console.warn(`[${slug}] unknown counter "${counterName}", skipping`);
            continue;
          }
          Object.assign(stats, counter(workDir));
        }
      }

      // Apply fixedFields override (e.g. firstCommit when source can't compute it)
      if (fixedFields) {
        for (const [k, v] of Object.entries(fixedFields)) {
          if (!stats[k]) stats[k] = v;
        }
      }

      // Language breakdown from GitHub languages API (skip for remote-stats
      // projects since their GitHub repo isn't representative of the source).
      if (!remoteStats) {
        const languages = await fetchLanguages(r.full_name);
        if (languages !== null) stats.languages = languages;

        // Fix-prefix commit count from local clone (cheap, always available).
        stats.fixes = { count: countFixCommits(workDir) };

        // Lines-deleted across history, scoped to the same LOC profile.
        // Captures refactors, dead code removal, simplifications, file deletes.
        stats.linesRefactored = { count: countLinesRefactored(workDir, loc) };

        // Lines-added across history (lifetime authoring), same LOC profile.
        // Captures depth of work — writes + rewrites — that `loc` flattens to net.
        stats.linesAuthored = { count: countLinesAuthored(workDir, loc) };

        // Merged-PR count from GitHub API (requires PAT with Pull requests: Read).
        const token = process.env.STATS_COLLECTOR_TOKEN || process.env.GITHUB_TOKEN;
        stats.prs = { merged: await fetchMergedPRCount(r.full_name, token) };
      }

      stats.repo = r.full_name;
      stats.branch = remoteStats ? null : branch;
      stats.source = source;
      if (remoteStats) stats.sourceUrl = remoteStats;
      stats.private = !!r.private;
      stats.archived = !!r.archived;
      stats.updatedAt = new Date().toISOString();

      const outPath = path.join(REPO_ROOT, `${slug}-stats.json`);
      fs.writeFileSync(outPath, JSON.stringify(stats, null, 2) + '\n');
      console.log(`[${slug}] wrote ${path.basename(outPath)}:`, JSON.stringify(stats));

      meta.projects[slug] = { ok: true, repo: r.full_name, branch: stats.branch, source, private: r.private, stats };
      okCount++;
    } catch (err) {
      console.error(`[${slug}] FAILED: ${err.message}`);
      meta.projects[slug] = { ok: false, repo: r.full_name, error: err.message };
    }
  }

  // Aggregate AI token usage from provider APIs + manual estimates.
  // Skipped when running for a single repo (--repo) since aggregate doesn't
  // belong in a per-project stats JSON.
  if (!onlyRepo) {
    console.log(`\n=== aggregating AI token usage ===`);
    try {
      const tokenCfg = cfg.tokens || {};
      meta.aggregateTokens = await aggregateTokens(tokenCfg);
      const t = meta.aggregateTokens;
      console.log(
        `Tokens: total=${t.total.toLocaleString()} ` +
          `(verified=${t.verified.toLocaleString()}, ` +
          `agent=${(t.agent || 0).toLocaleString()}, ` +
          `manual=${t.manual.toLocaleString()}, ` +
          `prorated=${(t.prorated || 0).toLocaleString()})`,
      );
      if (t.errors.length) console.warn(`Token errors: ${t.errors.join(' | ')}`);
    } catch (err) {
      console.error(`Token aggregation FAILED: ${err.message}`);
      meta.aggregateTokens = { error: err.message };
    }
  }

  // Latest release tags for the version chips shown on the portfolio. Fetched
  // INDEPENDENTLY of the per-repo stats loop above, so it works even for repos
  // in the stats `exclude` list — e.g. tangleglass-releases is excluded from stats
  // (release artifacts only) but its tag is the TangleGlass version shown on the site.
  // releases/latest returns the latest STABLE release (no drafts/pre-releases),
  // so an unpublished 0.7.0-rc never shows. slug -> tag string (or null).
  if (!onlyRepo && cfg.versions) {
    console.log(`\n=== fetching release tags + download assets ===`);
    const token = process.env.STATS_COLLECTOR_TOKEN || process.env.GITHUB_TOKEN;
    meta.versions = {};
    meta.downloads = {}; // slug -> [{ name, url, size, contentType }] for releases
                         // with downloadable assets (e.g. TangleGlass's .dmg + .exe).
                         // The portfolio categorizes by filename (.dmg → Mac, etc.).
    for (const [slug, fullName] of Object.entries(cfg.versions)) {
      try {
        const info = await fetchLatestReleaseInfo(fullName, token);
        meta.versions[slug] = info ? info.tag : null;
        if (info && info.assets.length) meta.downloads[slug] = info.assets;
        console.log(
          `[version] ${slug} (${fullName}): ${meta.versions[slug] ?? 'none'}` +
            (info && info.assets.length ? ` (+${info.assets.length} download assets)` : ''),
        );
      } catch (err) {
        console.warn(`[version] ${slug} (${fullName}) failed: ${err.message}`);
        meta.versions[slug] = null;
      }
    }
  }

  // Fetch overall GitHub contributions (all-time / lifetime total since 2025)
  if (!onlyRepo) {
    console.log(`\n=== fetching GitHub contributions ===`);
    const token = process.env.STATS_COLLECTOR_TOKEN || process.env.GITHUB_TOKEN;
    const contributions = await fetchContributions(owner, token);
    if (contributions !== null) {
      meta.aggregateContributions = contributions;
      console.log(`Contributions breakdown:`, JSON.stringify(contributions));
    }
  }

  let aggLoc = 0;
  let aggCommits = 0;
  let aggTests = 0;
  let aggFixes = 0;
  let aggPRs = 0;
  let aggRefactored = 0;
  let aggAuthored = 0;
  let prsCollected = 0;
  let prsNull = 0;
  let repoCount = 0;

  // Aggregate fix-commits + merged-PRs across all successfully collected repos.
  // Treat null PR counts as 0 in the aggregate so a single permission failure
  // doesn't poison the headline number; per-repo `null` is preserved separately
  // for debugging.
  if (!onlyRepo) {
    for (const slug of Object.keys(meta.projects)) {
      const p = meta.projects[slug];
      if (!p.ok || !p.stats) continue;
      repoCount++;
      aggLoc += p.stats.loc || 0;
      aggCommits += p.stats.commits || 0;
      aggTests += p.stats.tests || 0;
      aggFixes += p.stats.fixes?.count || 0;
      aggRefactored += p.stats.linesRefactored?.count || 0;
      aggAuthored += p.stats.linesAuthored?.count || 0;
      // Track null PR counts separately so we can warn when the PAT scope is
      // wrong (every repo returns null) vs. legitimate "no merged PRs yet".
      if (p.stats.prs && p.stats.prs.merged !== null && p.stats.prs.merged !== undefined) {
        prsCollected++;
        aggPRs += p.stats.prs.merged;
      } else if (p.stats.prs) {
        prsNull++;
      }
    }
    meta.aggregateFixes = { count: aggFixes };
    meta.aggregatePRs = { merged: aggPRs };
    meta.aggregateRefactored = { count: aggRefactored };
    meta.aggregateAuthored = { count: aggAuthored };

    // 7-day deltas — read the manifest from ~7 days ago via git history and
    // diff every aggregate. If the lookup fails (fresh repo, first run, etc.)
    // we skip the deltas — frontend handles the missing field gracefully.
    try {
      const oldSha = execSync(
        `git log --before='7 days ago' -n 1 --format='%H' -- _collect-meta.json`,
        { cwd: REPO_ROOT, encoding: 'utf8' },
      ).trim();
      if (oldSha) {
        const oldRaw = execSync(`git show ${oldSha}:_collect-meta.json`, {
          cwd: REPO_ROOT, encoding: 'utf8',
        });
        const oldMeta = JSON.parse(oldRaw);
        let oldLoc = 0, oldCommits = 0, oldTests = 0, oldProjects = 0;
        for (const p of Object.values(oldMeta.projects || {})) {
          if (!p.ok || !p.stats) continue;
          oldLoc += p.stats.loc || 0;
          oldCommits += p.stats.commits || 0;
          oldTests += p.stats.tests || 0;
          oldProjects++;
        }
        meta.aggregateDeltas = {
          windowDays: 7,
          fromSha: oldSha,
          loc: aggLoc - oldLoc,
          commits: aggCommits - oldCommits,
          tests: aggTests - oldTests,
          fixes: aggFixes - ((oldMeta.aggregateFixes || {}).count || 0),
          prs: aggPRs - ((oldMeta.aggregatePRs || {}).merged || 0),
          refactored: aggRefactored - ((oldMeta.aggregateRefactored || {}).count || 0),
          // Emit a 7-day delta only once a prior manifest actually carried the
          // field. Before that baseline exists, `aggAuthored - 0` would equal
          // the full lifetime total and render a misleading "+1.3M this week"
          // badge on launch day, so we surface null (frontend hides the badge).
          authored: oldMeta.aggregateAuthored
            ? aggAuthored - oldMeta.aggregateAuthored.count
            : null,
          // Net change in the number of tracked repos. Always computable (every
          // manifest has `projects`); the frontend hides the badge when it's 0,
          // so this only surfaces in weeks a repo was actually added/dropped.
          projects: repoCount - oldProjects,
          // Cloud-provider token growth over the window. NOTE: this is the
          // delta of the *cloud* total only — local inference (Monad-1 / the
          // OpenClaw fleet) is fetched live by the frontend and isn't in the
          // manifest, so it has no weekly baseline. The headline AI Tokens tile
          // shows cloud+local, so this badge tracks cloud momentum, not the
          // exact composite. Null until both manifests carry a numeric total.
          tokens:
            oldMeta.aggregateTokens && typeof oldMeta.aggregateTokens.total === 'number'
            && meta.aggregateTokens && typeof meta.aggregateTokens.total === 'number'
              ? meta.aggregateTokens.total - oldMeta.aggregateTokens.total
              : null,
          contributions:
            oldMeta.aggregateContributions && (typeof oldMeta.aggregateContributions.currentYear === 'number' || typeof oldMeta.aggregateContributions.total === 'number')
            && meta.aggregateContributions && typeof meta.aggregateContributions.currentYear === 'number'
              ? meta.aggregateContributions.currentYear - (typeof oldMeta.aggregateContributions.currentYear === 'number' ? oldMeta.aggregateContributions.currentYear : oldMeta.aggregateContributions.total)
              : null,
        };
        console.log(
          `Deltas (7d): loc=${meta.aggregateDeltas.loc.toLocaleString()} ` +
          `commits=${meta.aggregateDeltas.commits} tests=${meta.aggregateDeltas.tests} ` +
          `fixes=${meta.aggregateDeltas.fixes} prs=${meta.aggregateDeltas.prs} ` +
          `refactored=${meta.aggregateDeltas.refactored.toLocaleString()} ` +
          `authored=${meta.aggregateDeltas.authored === null ? 'n/a (no baseline)' : meta.aggregateDeltas.authored.toLocaleString()} ` +
          `projects=${meta.aggregateDeltas.projects} ` +
          `tokens=${meta.aggregateDeltas.tokens === null ? 'n/a (no baseline)' : meta.aggregateDeltas.tokens.toLocaleString()} ` +
          `contributions=${meta.aggregateDeltas.contributions === null ? 'n/a (no baseline)' : meta.aggregateDeltas.contributions.toLocaleString()}`,
        );
      } else {
        console.log('No manifest history older than 7 days — skipping aggregateDeltas.');
      }
    } catch (err) {
      console.warn(`[deltas] Could not compute 7-day deltas: ${err.message}`);
    }

    console.log(
      `Aggregates: fixes=${aggFixes.toLocaleString()} merged-PRs=${aggPRs.toLocaleString()} ` +
        `lines-refactored=${aggRefactored.toLocaleString()} ` +
        `lines-authored=${aggAuthored.toLocaleString()} ` +
        `(PR data from ${prsCollected}/${prsCollected + prsNull} repos)`,
    );

    // Sanity alarms — a sudden drop to 0 across many successful repos almost
    // always means a regression in the underlying collector path, not actual
    // zero activity.
    if (repoCount > 2 && aggFixes === 0) {
      console.warn(
        `WARN: aggregateFixes=0 across ${repoCount} successful repos — possible countFixCommits regression`,
      );
    }
    if (prsNull > 0 && prsCollected === 0) {
      console.warn(
        `WARN: ${prsNull} repos all returned null for PR count — STATS_COLLECTOR_TOKEN likely missing 'Pull requests: Read' scope`,
      );
    }
  }

  meta.runFinishedAt = new Date().toISOString();
  meta.okCount = okCount;

  if (!onlyRepo) {
    const force = args.includes('--force');
    if (prevOkCount > 0 && !force) {
      const okCountDropPct = ((prevOkCount - okCount) / prevOkCount) * 100;
      const locDropPct = prevLoc > 0 ? ((prevLoc - aggLoc) / prevLoc) * 100 : 0;
      
      // Drop threshold: 10%
      if (okCountDropPct > 10 || locDropPct > 10) {
        console.error(`\n❌ FATAL REGRESSION DETECTED:`);
        if (okCountDropPct > 10) {
          console.error(`   - Repository success count dropped from ${prevOkCount} to ${okCount} (${okCountDropPct.toFixed(1)}% drop)`);
        }
        if (locDropPct > 10) {
          console.error(`   - Aggregated LOC dropped from ${prevLoc.toLocaleString()} to ${aggLoc.toLocaleString()} (${locDropPct.toFixed(1)}% drop)`);
        }
        console.error(`   Abort: This drop usually means a credentials or permission issue is causing repositories to be skipped.`);
        console.error(`   To overwrite this safety guard, run with the --force flag.`);
        process.exit(3);
      }
    }

    fs.writeFileSync(
      manifestPath,
      JSON.stringify(meta, null, 2) + '\n',
    );
  }

  console.log(`\nSummary: ${okCount}/${filtered.length} repos collected.`);

  if (okCount === 0) {
    console.error('Zero repos succeeded — failing the run.');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(2);
});
