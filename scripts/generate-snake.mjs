#!/usr/bin/env node
/**
 * Custom GitHub Contribution Grid Snake SVG Generator
 *
 * Features:
 * 1. Strictly stays inside actual existing GitHub contribution calendar cells
 *    (zero out-of-bounds movement, never steps onto nonexistent future dates).
 * 2. Grows +1 segment for every eaten green cell (up to configurable maxLen).
 * 3. After eating all green cells, wanders randomly inside the grid for exactly 5s,
 *    then smoothly retracts its tail back to initial length and spawns a fresh batch
 *    of random green cells.
 * 4. Two-stage pure CSS @keyframes animation (100% compatible with GitHub README <img>):
 *    - Stage 1 (intro, plays once): eats the user's real GitHub contribution graph.
 *    - Stage 2 (loop, plays infinitely): cycles seamlessly through multiple distinct
 *      random green-cell batches.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_CONFIG = {
  tickMs: 100,             // 100ms per step (10 cells/sec)
  wanderMs: 5000,          // 5.0 seconds exact random wandering after eating all green cells
  initLen: 4,              // Initial snake length
  maxLen: 40,              // Safety cap for snake length
  randomRounds: 3,         // Number of distinct random green-cell batches in the infinite loop
  randomMinCells: 16,      // Minimum green cells per random batch
  randomMaxCells: 26,      // Maximum green cells per random batch
  spawnDurationTicks: 14,  // 1.4s smooth wave pop-in for newly spawned green cells
  cellSize: 12,
  cellGap: 4,
  padding: 12,
};

export const THEMES = {
  light: {
    border: "#1b1f230a",
    empty: "#ebedf0",
    levels: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"],
    snakeHead: [109, 40, 217], // #6d28d9
    snakeTail: [168, 85, 247], // #a855f7
  },
  dark: {
    border: "#ffffff0d",
    empty: "#161b22",
    levels: ["#161b22", "#0e4429", "#006d32", "#26a641", "#39d353"],
    snakeHead: [192, 132, 252], // #c084fc
    snakeTail: [126, 34, 206],  // #7e22ce
  },
};

const DIRS = [
  { dx: 1, dy: 0 },
  { dx: -1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: 0, dy: -1 },
];

function keyOf(x, y) {
  return `${x},${y}`;
}

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createRng(seedValue) {
  let state = (typeof seedValue === "number" ? seedValue : hashSeed(String(seedValue))) >>> 0;
  if (state === 0) state = 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parseUtcDateMs(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/**
 * Fetch GitHub contribution grid via GraphQL (when token is provided)
 * with automatic fallback to public HTML contribution calendar scraping.
 */
export async function fetchContributionGrid(username, token = process.env.GITHUB_TOKEN) {
  if (token) {
    try {
      const grid = await fetchViaGraphQL(username, token);
      if (grid.cells.length > 0) return grid;
    } catch (err) {
      console.warn(`[warn] GraphQL fetch failed (${err.message}), falling back to public calendar HTML...`);
    }
  }
  return fetchViaPublicHtml(username);
}

async function fetchViaGraphQL(username, token) {
  const query = `
    query($login: String!) {
      user(login: $login) {
        contributionsCollection {
          contributionCalendar {
            weeks {
              contributionDays {
                date
                contributionCount
                contributionLevel
              }
            }
          }
        }
      }
    }
  `;

  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "heluowen-custom-snake",
    },
    body: JSON.stringify({ query, variables: { login: username } }),
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(json.errors.map((e) => e.message).join("; "));
  }

  const weeks = json.data?.user?.contributionsCollection?.contributionCalendar?.weeks;
  if (!Array.isArray(weeks) || weeks.length === 0) {
    throw new Error("Empty contribution calendar from GraphQL");
  }

  const levelMap = {
    NONE: 0,
    FIRST_QUARTILE: 1,
    SECOND_QUARTILE: 2,
    THIRD_QUARTILE: 3,
    FOURTH_QUARTILE: 4,
  };

  const rawDays = [];
  for (let x = 0; x < weeks.length; x++) {
    for (const day of weeks[x].contributionDays) {
      const y = new Date(parseUtcDateMs(day.date)).getUTCDay();
      rawDays.push({
        x,
        y,
        date: day.date,
        level: levelMap[day.contributionLevel] ?? 0,
      });
    }
  }

  return normalizeGrid(rawDays);
}

async function fetchViaPublicHtml(username) {
  const url = `https://github.com/users/${encodeURIComponent(username)}/contributions`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; heluowen-custom-snake)",
      Accept: "text/html",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  const html = await res.text();
  const tdRegex = /<td\b[^>]*>/g;
  const parsed = [];
  let match;
  while ((match = tdRegex.exec(html)) !== null) {
    const tag = match[0];
    const dateMatch = tag.match(/\bdata-date="(\d{4}-\d{2}-\d{2})"/);
    const levelMatch = tag.match(/\bdata-level="(\d+)"/);
    if (dateMatch && levelMatch) {
      parsed.push({
        date: dateMatch[1],
        level: Math.max(0, Math.min(4, Number(levelMatch[1]))),
      });
    }
  }

  if (parsed.length === 0) {
    throw new Error("Could not parse any contribution cells from GitHub HTML");
  }

  parsed.sort((a, b) => a.date.localeCompare(b.date));
  const firstMs = parseUtcDateMs(parsed[0].date);
  const firstDow = new Date(firstMs).getUTCDay();
  const firstSundayMs = firstMs - firstDow * 86400000;

  const rawDays = parsed.map((d) => {
    const ms = parseUtcDateMs(d.date);
    const diffDays = Math.round((ms - firstSundayMs) / 86400000);
    return {
      x: Math.floor(diffDays / 7),
      y: diffDays % 7,
      date: d.date,
      level: d.level,
    };
  });

  return normalizeGrid(rawDays);
}

export function normalizeGrid(rawDays) {
  const dedup = new Map();
  let maxX = 0;
  let latestDate = "";

  for (const d of rawDays) {
    if (d.x < 0 || d.y < 0 || d.y > 6) continue;
    const key = keyOf(d.x, d.y);
    dedup.set(key, { x: d.x, y: d.y, key, date: d.date || "", level: d.level || 0 });
    if (d.x > maxX) maxX = d.x;
    if (d.date && d.date > latestDate) latestDate = d.date;
  }

  const cells = Array.from(dedup.values()).sort((a, b) => (a.x - b.x) || (a.y - b.y));
  const validSet = new Set(cells.map((c) => c.key));
  const neighborMap = new Map();

  for (const c of cells) {
    const list = [];
    for (const { dx, dy } of DIRS) {
      const nx = c.x + dx;
      const ny = c.y + dy;
      const nk = keyOf(nx, ny);
      if (validSet.has(nk)) {
        list.push({ x: nx, y: ny, key: nk });
      }
    }
    neighborMap.set(c.key, list);
  }

  return {
    width: maxX + 1,
    height: 7,
    latestDate,
    cells,
    cellMap: dedup,
    validSet,
    neighborMap,
  };
}

function getNeighbors(grid, cell) {
  return grid.neighborMap.get(cell.key) || [];
}

function isInteriorCell(grid, cell) {
  return cell.x >= 2 && cell.x <= grid.width - 3 && cell.y >= 1 && cell.y <= 5;
}

function isDegreeOne(grid, cell) {
  return getNeighbors(grid, cell).length <= 1;
}

function pickInitialPose(grid, initLen) {
  // Prefer a horizontal 4-cell segment on empty interior cells near the left side
  const candidates = [];
  for (let x = 1; x <= grid.width - initLen - 1; x++) {
    for (let y = 0; y < grid.height; y++) {
      const segs = [];
      let allValid = true;
      let greenCount = 0;
      for (let i = 0; i < initLen; i++) {
        // Head at right-most cell (x + initLen - 1), tail at x
        const c = grid.cellMap.get(keyOf(x + initLen - 1 - i, y));
        if (!c || isDegreeOne(grid, c)) {
          allValid = false;
          break;
        }
        if (c.level > 0) greenCount++;
        segs.push({ x: c.x, y: c.y, key: c.key });
      }
      if (!allValid) continue;
      const centerDist = Math.abs(y - 3) + Math.abs(x - 2) * 0.25;
      candidates.push({ segs, greenCount, centerDist });
    }
  }

  candidates.sort((a, b) => (a.greenCount - b.greenCount) || (a.centerDist - b.centerDist));
  if (candidates.length > 0) return candidates[0].segs;

  // Fallback: any simple path of length initLen inside validSet
  for (const start of grid.cells) {
    const path = [start];
    const used = new Set([start.key]);
    while (path.length < initLen) {
      const next = getNeighbors(grid, path[path.length - 1]).find((n) => !used.has(n.key));
      if (!next) break;
      path.push(next);
      used.add(next.key);
    }
    if (path.length === initLen) {
      return path.reverse().map((c) => ({ x: c.x, y: c.y, key: c.key }));
    }
  }
  throw new Error("Grid too small to place initial snake");
}

function floodFillCount(grid, start, blockedSet, limit = Infinity) {
  const visited = new Set([start.key]);
  const queue = [start];
  let qi = 0;
  while (qi < queue.length && visited.size < limit) {
    const cur = queue[qi++];
    for (const n of getNeighbors(grid, cur)) {
      if (visited.has(n.key) || blockedSet.has(n.key)) continue;
      visited.add(n.key);
      queue.push(n);
    }
  }
  return visited.size;
}

function canReachCell(grid, start, targetKey, blockedSet) {
  if (start.key === targetKey) return true;
  const visited = new Set([start.key]);
  const queue = [start];
  let qi = 0;
  while (qi < queue.length) {
    const cur = queue[qi++];
    for (const n of getNeighbors(grid, cur)) {
      if (n.key === targetKey) return true;
      if (visited.has(n.key) || blockedSet.has(n.key)) continue;
      visited.add(n.key);
      queue.push(n);
    }
  }
  return false;
}

function isFutureSnakeSafe(grid, futureSnake, strict = true) {
  const head = futureSnake[0];
  const tail = futureSnake[futureSnake.length - 1];
  const bodyBlocked = new Set();
  for (let i = 0; i < futureSnake.length - 1; i++) {
    bodyBlocked.add(futureSnake[i].key);
  }
  const canTail = canReachCell(grid, head, tail.key, bodyBlocked);
  if (canTail) return true;

  // Fallback area check when tail is momentarily behind a pinch
  const fullBlocked = new Set(futureSnake.map((s) => s.key));
  const freeTarget = strict ? Math.min(grid.cells.length - futureSnake.length, futureSnake.length + 14) : Math.min(8, grid.cells.length - futureSnake.length);
  const reachable = floodFillCount(grid, head, fullBlocked, freeTarget + 1);
  return reachable >= Math.max(3, freeTarget);
}

function simulatePath(snake, path, willGrow) {
  let cur = snake.slice();
  for (let i = 0; i < path.length; i++) {
    const step = path[i];
    const growNow = willGrow && i === path.length - 1;
    cur = growNow ? [step, ...cur] : [step, ...cur.slice(0, cur.length - 1)];
  }
  return cur;
}

/**
 * BFS shortest paths from snake head to all reachable green cells.
 * Prefers straight motion on ties for smoother paths & smaller SVG keyframes.
 */
function findBfsPathsToTargets(grid, snake, targetSet, extraBlocked = null, avoidDegreeOne = true) {
  const head = snake[0];
  const prevDir = snake.length >= 2
    ? { dx: head.x - snake[1].x, dy: head.y - snake[1].y }
    : { dx: 1, dy: 0 };

  // Treat current body (excluding tail, which vacates immediately on step 1) as blocked.
  // Note: if extraBlocked contains cells, block them too.
  const blocked = new Set();
  for (let i = 0; i < snake.length - 1; i++) {
    blocked.add(snake[i].key);
  }
  if (extraBlocked) {
    for (const k of extraBlocked) blocked.add(k);
  }

  const visited = new Set([head.key]);
  const parent = new Map();
  const dirFrom = new Map([[head.key, prevDir]]);
  const queue = [head];
  const foundPaths = [];
  let qi = 0;

  while (qi < queue.length) {
    const cur = queue[qi++];
    const curDir = dirFrom.get(cur.key);

    // Order neighbors so continuing straight is explored first
    const neighs = getNeighbors(grid, cur).slice().sort((a, b) => {
      const sa = (a.x - cur.x === curDir.dx && a.y - cur.y === curDir.dy) ? 0 : 1;
      const sb = (b.x - cur.x === curDir.dx && b.y - cur.y === curDir.dy) ? 0 : 1;
      return sa - sb;
    });

    for (const n of neighs) {
      if (visited.has(n.key)) continue;
      if (blocked.has(n.key)) continue;
      if (avoidDegreeOne && isDegreeOne(grid, n) && !targetSet.has(n.key)) continue;

      visited.add(n.key);
      parent.set(n.key, cur);
      dirFrom.set(n.key, { dx: n.x - cur.x, dy: n.y - cur.y });

      if (targetSet.has(n.key)) {
        const path = [];
        let node = n;
        while (node && node.key !== head.key) {
          path.push(node);
          node = parent.get(node.key);
        }
        path.reverse();
        foundPaths.push(path);
      } else {
        queue.push(n);
      }
    }
  }

  return foundPaths;
}

/**
 * Pick a safe 1-step fallback move when no green cell is safely reachable directly.
 */
function pickSafeMove(grid, snake, rng = null, preferInterior = false, avoidSet = null) {
  const head = snake[0];
  const tail = snake[snake.length - 1];
  const prevDir = snake.length >= 2
    ? { dx: head.x - snake[1].x, dy: head.y - snake[1].y }
    : { dx: 1, dy: 0 };

  const bodyNoTail = new Set();
  for (let i = 0; i < snake.length - 1; i++) {
    bodyNoTail.add(snake[i].key);
  }

  const legal = [];
  for (const n of getNeighbors(grid, head)) {
    if (bodyNoTail.has(n.key)) continue;
    if (avoidSet && avoidSet.has(n.key)) continue;
    legal.push(n);
  }

  // Filter out degree-1 dead ends if alternatives exist
  let candidates = legal.filter((n) => !isDegreeOne(grid, n));
  if (candidates.length === 0) candidates = legal;

  if (candidates.length === 0) {
    // Only happens on a true degree-1 Sunday tip (e.g. col 52 has only row 0)
    // Stay strictly inside validSet by stepping back to the only valid neighbor.
    const anyNeighbor = getNeighbors(grid, head);
    if (anyNeighbor.length === 0) throw new Error(`Isolated grid cell at ${head.key}`);
    return anyNeighbor[0];
  }

  const evaluated = candidates.map((n) => {
    const nextSnake = [n, ...snake.slice(0, snake.length - 1)];
    const nextBlocked = new Set();
    for (let i = 0; i < nextSnake.length - 1; i++) nextBlocked.add(nextSnake[i].key);
    const reachesTail = canReachCell(grid, n, nextSnake[nextSnake.length - 1].key, nextBlocked);
    const area = floodFillCount(grid, n, new Set(nextSnake.map((s) => s.key)), snake.length + 25);
    const straight = (n.x - head.x === prevDir.dx && n.y - head.y === prevDir.dy);
    const interior = isInteriorCell(grid, n);
    const centerDist = Math.abs(n.y - 3) + Math.abs(n.x - Math.floor(grid.width / 2)) * 0.1;
    const tailDist = Math.abs(n.x - tail.x) + Math.abs(n.y - tail.y);
    return { n, reachesTail, area, straight, interior, centerDist, tailDist };
  });

  if (rng) {
    // Random wandering mode: choose randomly among safe moves
    let pool = evaluated.filter((e) => e.reachesTail && e.area >= Math.min(snake.length + 4, 18));
    if (pool.length === 0) pool = evaluated.filter((e) => e.reachesTail);
    if (pool.length === 0) {
      const maxArea = Math.max(...evaluated.map((e) => e.area));
      pool = evaluated.filter((e) => e.area >= maxArea - 2);
    }

    // Gentle organic weighting: slightly favor going straight and staying away from extreme corners
    const weights = pool.map((e) => {
      let w = e.straight ? 1.45 : 1.0;
      if (e.interior) w *= 1.15;
      return w;
    });
    const totalW = weights.reduce((a, b) => a + b, 0);
    let r = rng() * totalW;
    for (let i = 0; i < pool.length; i++) {
      r -= weights[i];
      if (r <= 0) return pool[i].n;
    }
    return pool[pool.length - 1].n;
  }

  // Deterministic safe move (tail chasing / interior steering)
  evaluated.sort((a, b) => {
    if (a.reachesTail !== b.reachesTail) return a.reachesTail ? -1 : 1;
    if (preferInterior && a.interior !== b.interior) return a.interior ? -1 : 1;
    if (Math.abs(a.area - b.area) >= 4) return b.area - a.area;
    if (preferInterior) return a.centerDist - b.centerDist;
    return b.tailDist - a.tailDist;
  });
  return evaluated[0].n;
}

/**
 * Navigate a short snake (len = initLen) to an exact target pose [T0, T1, T2, T3]
 * while avoiding avoidCells (so respawning Batch #1 cells are never stepped on).
 */
function guideShortSnakeToPose(grid, startSnake, targetPose, avoidCells = new Set()) {
  const steps = [];
  let snake = startSnake.slice();
  const tailTarget = targetPose[targetPose.length - 1];
  const runwayKeys = new Set(targetPose.slice(0, targetPose.length - 1).map((c) => c.key));
  const fullTargetKeys = new Set(targetPose.map((c) => c.key));

  const posesMatch = (a, b) =>
    a.length === b.length && a.every((c, idx) => c.key === b[idx].key);

  if (posesMatch(snake, targetPose)) return { steps, snake };

  // Step 1: If any segment currently sits on targetPose, move a few steps clear of targetPose first
  let safety = 0;
  while (snake.some((s) => fullTargetKeys.has(s.key)) && safety < 25) {
    safety++;
    const bodyNoTail = new Set(snake.slice(0, snake.length - 1).map((s) => s.key));
    const neighs = getNeighbors(grid, snake[0]).filter(
      (n) => !bodyNoTail.has(n.key) && !isDegreeOne(grid, n) && !avoidCells.has(n.key)
    );
    const out = neighs.filter((n) => !fullTargetKeys.has(n.key));
    const pick = (out.length ? out : neighs)[0] || pickSafeMove(grid, snake, null, true, avoidCells);
    steps.push(pick);
    snake = [pick, ...snake.slice(0, snake.length - 1)];
  }

  // Step 2: BFS from head to tailTarget, avoiding runwayKeys, avoidCells, and current body
  const approachRunway = (extraBlocked) => {
    const paths = findBfsPathsToTargets(
      grid,
      snake,
      new Set([tailTarget.key]),
      extraBlocked,
      true
    );
    return paths.length > 0 ? paths[0] : null;
  };

  const blockedWithAvoid = new Set([...runwayKeys, ...avoidCells]);
  let pathToTail = approachRunway(blockedWithAvoid);
  if (!pathToTail) {
    // Relax avoidCells if Batch #1 somehow fenced off tailTarget
    pathToTail = approachRunway(runwayKeys);
  }
  if (!pathToTail) {
    // Take a couple of clearing steps and retry
    for (let retry = 0; retry < 12 && !pathToTail; retry++) {
      const m = pickSafeMove(grid, snake, null, true, null);
      steps.push(m);
      snake = [m, ...snake.slice(0, snake.length - 1)];
      pathToTail = approachRunway(runwayKeys);
    }
  }
  if (!pathToTail) {
    throw new Error("Failed to find homing path to target pose");
  }

  for (const step of pathToTail) {
    steps.push(step);
    snake = [step, ...snake.slice(0, snake.length - 1)];
  }

  // Step 3: Walk along runway T_{n-2} -> ... -> T_0 to lock into exact targetPose
  for (let i = targetPose.length - 2; i >= 0; i--) {
    const step = targetPose[i];
    steps.push(step);
    snake = [step, ...snake.slice(0, snake.length - 1)];
  }

  if (!posesMatch(snake, targetPose)) {
    throw new Error("Homing did not end on exact target pose");
  }

  return { steps, snake };
}

/**
 * Generate a fresh batch of random green cells inside validSet, excluding forbiddenKeys.
 */
function generateRandomGreenBatch(grid, rng, config, forbiddenKeys) {
  const count =
    config.randomMinCells +
    Math.floor(rng() * (config.randomMaxCells - config.randomMinCells + 1));

  // Avoid degree-1 Sunday tip cells for random batches so gameplay stays 100% smooth
  const eligible = grid.cells.filter(
    (c) => !forbiddenKeys.has(c.key) && !isDegreeOne(grid, c)
  );
  const targetCount = Math.min(count, eligible.length);
  const picked = new Map();

  // Mix ~55% organic mini-clusters + ~45% scattered cells so it feels like a lively activity board
  const seedClusters = Math.max(2, Math.floor(targetCount / 5));
  let attempts = 0;

  while (picked.size < Math.floor(targetCount * 0.55) && attempts < 200) {
    attempts++;
    const anchor = eligible[Math.floor(rng() * eligible.length)];
    if (!anchor || picked.has(anchor.key)) continue;
    const clusterSize = 2 + Math.floor(rng() * 3); // 2..4 cells
    let cur = anchor;
    for (let k = 0; k < clusterSize && picked.size < targetCount; k++) {
      if (!picked.has(cur.key) && !forbiddenKeys.has(cur.key) && !isDegreeOne(grid, cur)) {
        picked.set(cur.key, pickGreenLevel(rng));
      }
      const neighs = getNeighbors(grid, cur).filter(
        (n) => !picked.has(n.key) && !forbiddenKeys.has(n.key) && !isDegreeOne(grid, n)
      );
      if (neighs.length === 0) break;
      cur = neighs[Math.floor(rng() * neighs.length)];
    }
  }

  // Fill remainder uniformly across eligible cells
  const remaining = eligible.filter((c) => !picked.has(c.key));
  for (let i = remaining.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
  }
  for (const c of remaining) {
    if (picked.size >= targetCount) break;
    picked.set(c.key, pickGreenLevel(rng));
  }

  return picked; // Map<cellKey, level 1..4>
}

function pickGreenLevel(rng) {
  const r = rng();
  if (r < 0.36) return 1;
  if (r < 0.68) return 2;
  if (r < 0.88) return 3;
  return 4;
}

/**
 * Helper class that records every tick of a stage (intro or loop),
 * tracking exact segment lifespans (birth, movement, 2x retraction) and cell color transitions.
 */
class StageRecorder {
  constructor(grid, startSnake, initialGreenMap, config) {
    this.grid = grid;
    this.config = config;
    this.tick = 0;
    this.snake = startSnake.slice();
    this.maxLenSeen = this.snake.length;

    // lifespans[k] = array of { pts: [{ t, x, y }], startT, endT }
    this.lifespans = [];
    this.activeLifespan = new Map();

    for (let k = 0; k < this.snake.length; k++) {
      const ls = { pts: [{ t: 0, x: this.snake[k].x, y: this.snake[k].y }] };
      this.lifespans[k] = [ls];
      this.activeLifespan.set(k, ls);
    }

    // cellEvents: Map<cellKey, Array<{ t, type: 'init'|'eat'|'spawn', level }>>
    this.cellEvents = new Map();
    for (const [k, level] of initialGreenMap.entries()) {
      this.cellEvents.set(k, [{ t: 0, type: "init", level }]);
    }

    // Audit stats
    this.stats = {
      eatSteps: 0,
      wanderSteps: 0,
      shrinkSteps: 0,
      glideSteps: 0,
      cellsEaten: 0,
      outOfBoundsCount: 0,
      selfCollisionCount: 0,
      rounds: [],
    };
  }

  ensureLifespanArray(k) {
    if (!this.lifespans[k]) this.lifespans[k] = [];
  }

  validateStep(nextHead, growing) {
    if (!this.grid.validSet.has(nextHead.key)) {
      this.stats.outOfBoundsCount++;
      throw new Error(`Out-of-bounds move detected at tick ${this.tick + 1}: ${nextHead.key}`);
    }
    const checkLen = growing ? this.snake.length : this.snake.length - 1;
    for (let i = 0; i < checkLen; i++) {
      if (this.snake[i].key === nextHead.key) {
        // Allowed ONLY if head was stuck on a true degree-1 Sunday tip
        if (!isDegreeOne(this.grid, this.snake[0])) {
          this.stats.selfCollisionCount++;
        }
      }
    }
  }

  /**
   * Advance snake by 1 tick to nextHead.
   * mode: 'normal' | 'grow' | 'shrink'
   */
  stepTo(nextHead, mode = "normal") {
    const prevTick = this.tick;
    const nextTick = prevTick + 1;
    const prevSnake = this.snake;
    const growing = mode === "grow" && prevSnake.length < this.config.maxLen;
    const shrinking = mode === "shrink" && prevSnake.length > this.config.initLen;

    this.validateStep(nextHead, growing);

    let nextSnake;
    if (growing) {
      nextSnake = [nextHead, ...prevSnake];
      const newSegIdx = nextSnake.length - 1;
      const tailPos = prevSnake[prevSnake.length - 1];
      this.ensureLifespanArray(newSegIdx);

      // New tail segment becomes visible at prevTick directly underneath old tail (tailPos),
      // stays stationary at tailPos while old tail glides forward to nextTick!
      const ls = {
        pts: [
          { t: prevTick, x: tailPos.x, y: tailPos.y },
          { t: nextTick, x: tailPos.x, y: tailPos.y },
        ],
      };
      this.lifespans[newSegIdx].push(ls);
      this.activeLifespan.set(newSegIdx, ls);

      for (let k = 0; k < newSegIdx; k++) {
        this.activeLifespan.get(k).pts.push({ t: nextTick, x: nextSnake[k].x, y: nextSnake[k].y });
      }
    } else if (shrinking) {
      // Head moves forward, tail retracts at 2x speed (A -> B at t+0.5 -> C at t+1) under seg[k-1]
      const poppedIdx = prevSnake.length - 1;
      nextSnake = [nextHead, ...prevSnake.slice(0, prevSnake.length - 2)];
      const segA = prevSnake[poppedIdx];
      const segB = prevSnake[poppedIdx - 1];
      const segC = nextSnake[poppedIdx - 1]; // where seg[poppedIdx - 1] lands at nextTick

      const poppedLs = this.activeLifespan.get(poppedIdx);
      poppedLs.pts.push({ t: prevTick + 0.5, x: segB.x, y: segB.y });
      poppedLs.pts.push({ t: nextTick, x: segC.x, y: segC.y });
      this.activeLifespan.delete(poppedIdx);

      for (let k = 0; k < nextSnake.length; k++) {
        this.activeLifespan.get(k).pts.push({ t: nextTick, x: nextSnake[k].x, y: nextSnake[k].y });
      }
    } else {
      nextSnake = [nextHead, ...prevSnake.slice(0, prevSnake.length - 1)];
      for (let k = 0; k < nextSnake.length; k++) {
        this.activeLifespan.get(k).pts.push({ t: nextTick, x: nextSnake[k].x, y: nextSnake[k].y });
      }
    }

    this.tick = nextTick;
    this.snake = nextSnake;
    if (nextSnake.length > this.maxLenSeen) {
      this.maxLenSeen = nextSnake.length;
    }
  }

  recordEat(cellKey) {
    if (!this.cellEvents.has(cellKey)) this.cellEvents.set(cellKey, []);
    this.cellEvents.get(cellKey).push({ t: this.tick, type: "eat", level: 0 });
    this.stats.cellsEaten++;
  }

  recordBatchSpawn(batchMap, startTick, endTick, rng) {
    // Stagger spawn left-to-right with subtle organic jitter across [startTick, endTick]
    const entries = Array.from(batchMap.entries()).map(([key, level]) => {
      const c = this.grid.cellMap.get(key);
      const normX = c.x / Math.max(1, this.grid.width - 1);
      const jitter = (rng() - 0.5) * 0.25;
      return { key, level, order: normX + jitter };
    });
    entries.sort((a, b) => a.order - b.order);

    const span = Math.max(1, endTick - startTick);
    for (let i = 0; i < entries.length; i++) {
      const frac = entries.length === 1 ? 0.5 : i / (entries.length - 1);
      const spawnT = startTick + frac * span;
      if (!this.cellEvents.has(entries[i].key)) this.cellEvents.set(entries[i].key, []);
      this.cellEvents.get(entries[i].key).push({
        t: spawnT,
        type: "spawn",
        level: entries[i].level,
      });
    }
  }

  /**
   * Run one complete round:
   * 1) Eat all green cells in activeGreenMap (growing +1 per cell up to maxLen)
   * 2) Randomly wander for exactly wanderTicks (50 ticks = 5.0s)
   * 3) Shrink back down to initLen
   * 4) Glide (or home to targetPose) while spawning nextBatchMap
   */
  runRound({ activeGreenMap, rng, nextBatchMap = null, targetPose = null, generateNextBatch = false }) {
    const roundInfo = {
      startTick: this.tick,
      initialGreenCount: activeGreenMap.size,
      startLen: this.snake.length,
    };

    // If any green cell happens to be underneath the starting snake body, mark eaten at start
    const remaining = new Map(activeGreenMap);
    for (const seg of this.snake) {
      if (remaining.has(seg.key)) {
        remaining.delete(seg.key);
        this.recordEat(seg.key);
      }
    }

    // --- PHASE 1: EAT ALL GREEN CELLS ---
    const eatStart = this.tick;
    let stuckCounter = 0;
    let guard = 0;
    const maxEatSteps = 4500;

    while (remaining.size > 0 && guard < maxEatSteps) {
      guard++;
      const remainingKeys = new Set(remaining.keys());
      // Only allow degree-1 targets if no degree >= 2 targets remain
      const nonDegOneKeys = new Set(
        Array.from(remainingKeys).filter((k) => !isDegreeOne(this.grid, this.grid.cellMap.get(k)))
      );
      const searchTargets = nonDegOneKeys.size > 0 ? nonDegOneKeys : remainingKeys;

      const paths = findBfsPathsToTargets(this.grid, this.snake, searchTargets, null, nonDegOneKeys.size > 0);
      let chosenStep = null;

      // Choose nearest path whose post-eat state remains safe
      const strictSafety = stuckCounter < 80;
      for (const path of paths) {
        const willGrow = this.snake.length < this.config.maxLen;
        const future = simulatePath(this.snake, path, willGrow);
        if (isFutureSnakeSafe(this.grid, future, strictSafety) || nonDegOneKeys.size === 0) {
          chosenStep = path[0];
          break;
        }
      }

      if (!chosenStep && paths.length > 0 && stuckCounter >= 120) {
        chosenStep = paths[0][0];
      }

      if (!chosenStep) {
        chosenStep = pickSafeMove(this.grid, this.snake, null, false, null);
        stuckCounter++;
      } else {
        stuckCounter = 0;
      }

      const willEat = remaining.has(chosenStep.key);
      this.stepTo(chosenStep, willEat ? "grow" : "normal");
      this.stats.eatSteps++;

      if (willEat) {
        remaining.delete(chosenStep.key);
        this.recordEat(chosenStep.key);
        stuckCounter = 0;
      }
    }

    if (remaining.size > 0) {
      throw new Error(`Failed to eat all green cells (${remaining.size} remaining)`);
    }

    roundInfo.eatEndTick = this.tick;
    roundInfo.eatTicks = this.tick - eatStart;
    roundInfo.peakLen = this.snake.length;

    // --- PHASE 2: RANDOM WANDER FOR EXACTLY 5 SECONDS ---
    const wanderTicks = Math.round(this.config.wanderMs / this.config.tickMs);
    const wanderStart = this.tick;
    for (let i = 0; i < wanderTicks; i++) {
      const next = pickSafeMove(this.grid, this.snake, rng, false, null);
      this.stepTo(next, "normal");
      this.stats.wanderSteps++;
    }
    roundInfo.wanderEndTick = this.tick;
    roundInfo.wanderTicks = this.tick - wanderStart;

    // --- PHASE 3: SHRINK BACK TO INITIAL LENGTH ---
    const shrinkStart = this.tick;
    while (this.snake.length > this.config.initLen) {
      const next = pickSafeMove(this.grid, this.snake, null, true, null);
      this.stepTo(next, "shrink");
      this.stats.shrinkSteps++;
    }
    roundInfo.shrinkEndTick = this.tick;
    roundInfo.shrinkTicks = this.tick - shrinkStart;

    // --- PHASE 4: GLIDE / HOME & SPAWN NEW RANDOM GREEN CELLS ---
    const spawnStart = this.tick;
    let spawnedBatch = nextBatchMap;

    if (targetPose) {
      // Final round of loop: glide back to exact H_pose while avoiding Batch #1 cells
      const avoid = spawnedBatch ? new Set(spawnedBatch.keys()) : new Set();
      let { steps } = guideShortSnakeToPose(this.grid, this.snake, targetPose, avoid);
      // If already very close to H_pose, take a short scenic interior loop first so
      // Batch #1 always has a full smooth wave pop-in AFTER shrinking finishes.
      let padGuard = 0;
      while (steps.length < this.config.spawnDurationTicks + 2 && padGuard < 10) {
        padGuard++;
        const m = pickSafeMove(this.grid, this.snake, null, true, avoid);
        this.stepTo(m, "normal");
        this.stats.glideSteps++;
        steps = guideShortSnakeToPose(this.grid, this.snake, targetPose, avoid).steps;
      }
      for (const s of steps) {
        this.stepTo(s, "normal");
        this.stats.glideSteps++;
      }
      const actualSpawnStart = Math.max(spawnStart + 1, this.tick - this.config.spawnDurationTicks - 1);
      const actualSpawnEnd = Math.max(actualSpawnStart + 2, this.tick - 2);
      if (spawnedBatch) {
        this.recordBatchSpawn(spawnedBatch, actualSpawnStart, actualSpawnEnd, rng);
      }
    } else {
      // Plan a short smooth interior glide, tracking every occupied cell so new green cells
      // NEVER pop in underneath the gliding snake!
      const forbidden = new Set(this.snake.map((s) => s.key));
      const glideTicks = this.config.spawnDurationTicks;
      for (let i = 0; i < glideTicks; i++) {
        const next = pickSafeMove(this.grid, this.snake, null, true, null);
        this.stepTo(next, "normal");
        this.stats.glideSteps++;
        for (const s of this.snake) forbidden.add(s.key);
      }
      // Make sure final pose is in a safe roomy spot (not right on a corner)
      let extra = 0;
      while (!isInteriorCell(this.grid, this.snake[0]) && extra < 6) {
        const next = pickSafeMove(this.grid, this.snake, null, true, null);
        this.stepTo(next, "normal");
        this.stats.glideSteps++;
        for (const s of this.snake) forbidden.add(s.key);
        extra++;
      }

      if (generateNextBatch) {
        spawnedBatch = generateRandomGreenBatch(this.grid, rng, this.config, forbidden);
      }
      if (spawnedBatch) {
        this.recordBatchSpawn(spawnedBatch, spawnStart + 1, this.tick - 2, rng);
      }
    }

    roundInfo.endTick = this.tick;
    roundInfo.endLen = this.snake.length;
    roundInfo.spawnedCount = spawnedBatch ? spawnedBatch.size : 0;
    this.stats.rounds.push(roundInfo);

    return { spawnedBatch, endPose: this.snake.slice() };
  }
}

/**
 * Run the complete 2-stage simulation:
 * - intro: Real GitHub contribution graph -> 5s random wander -> shrink -> spawn Random Batch #1
 * - loop:  Random Batch #1 -> 5s wander -> shrink -> Batch #2 -> ... -> Batch #N -> home to H_pose & respawn Batch #1
 */
export function simulateTwoStage(grid, options = {}) {
  const config = { ...DEFAULT_CONFIG, ...options };
  const seed = options.seed ?? `${options.username || "user"}:${grid.latestDate || "2026"}`;
  const rng = createRng(seed);

  const realGreenMap = new Map();
  for (const c of grid.cells) {
    if (c.level > 0) realGreenMap.set(c.key, c.level);
  }

  const startPose = pickInitialPose(grid, config.initLen);

  // --- STAGE 1: INTRO (Real Contributions) ---
  const intro = new StageRecorder(grid, startPose, realGreenMap, config);
  const { spawnedBatch: batch1, endPose: handoffPose } = intro.runRound({
    activeGreenMap: realGreenMap,
    rng,
    generateNextBatch: true,
  });

  // --- STAGE 2: INFINITE LOOP (Multiple Fresh Random Batches) ---
  const loop = new StageRecorder(grid, handoffPose, batch1, config);
  let curBatch = batch1;

  for (let r = 0; r < config.randomRounds; r++) {
    const isLast = r === config.randomRounds - 1;
    const { spawnedBatch } = loop.runRound({
      activeGreenMap: curBatch,
      rng,
      nextBatchMap: isLast ? batch1 : null,
      targetPose: isLast ? handoffPose : null,
      generateNextBatch: !isLast,
    });
    curBatch = spawnedBatch;
  }

  // Verify exact seamless loop closure
  const loopClosed =
    loop.snake.length === handoffPose.length &&
    loop.snake.every((c, i) => c.key === handoffPose[i].key);
  if (!loopClosed) {
    throw new Error("Loop stage failed to close seamlessly onto handoffPose");
  }

  return {
    config,
    grid,
    intro,
    loop,
    handoffPose,
    maxSnakeLen: Math.max(intro.maxLenSeen, loop.maxLenSeen),
  };
}

function fmtPct(ticks, totalTicks) {
  const pct = Math.max(0, Math.min(100, (ticks / totalTicks) * 100));
  return `${Number(pct.toFixed(3))}%`;
}

function fmtPx(n) {
  return `${Math.round(n)}px`;
}

/**
 * Compress collinear constant-velocity waypoints inside a single active lifespan.
 */
function compressWaypoints(pts) {
  if (pts.length <= 2) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = out[out.length - 1];
    const cur = pts[i];
    const next = pts[i + 1];
    const dt1 = cur.t - prev.t;
    const dt2 = next.t - cur.t;
    if (dt1 <= 0 || dt2 <= 0) {
      out.push(cur);
      continue;
    }
    const vx1 = (cur.x - prev.x) / dt1;
    const vy1 = (cur.y - prev.y) / dt1;
    const vx2 = (next.x - cur.x) / dt2;
    const vy2 = (next.y - cur.y) / dt2;
    if (Math.abs(vx1 - vx2) > 1e-6 || Math.abs(vy1 - vy2) > 1e-6) {
      out.push(cur);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

function buildSegmentKeyframes(kfName, lifespans, totalTicks, pitch, alwaysVisible) {
  const frames = [];
  const eps = 0.025; // 2.5ms sharp step for opacity transitions

  const pushFrame = (t, x, y, opacity = null) => {
    const clampedT = Math.max(0, Math.min(totalTicks, t));
    const pct = fmtPct(clampedT, totalTicks);
    const props = `transform:translate(${fmtPx(x * pitch)},${fmtPx(y * pitch)})${
      opacity !== null ? `;opacity:${opacity}` : ""
    }`;
    if (frames.length > 0 && frames[frames.length - 1].pct === pct) {
      frames[frames.length - 1].props = props;
    } else {
      frames.push({ pct, props });
    }
  };

  if (alwaysVisible) {
    const pts = compressWaypoints(lifespans[0].pts);
    for (const p of pts) {
      pushFrame(p.t, p.x, p.y, null);
    }
  } else {
    if (!lifespans || lifespans.length === 0) return "";

    for (let li = 0; li < lifespans.length; li++) {
      const pts = compressWaypoints(lifespans[li].pts);
      const first = pts[0];
      const last = pts[pts.length - 1];

      if (li === 0) {
        if (first.t > 0) {
          pushFrame(0, first.x, first.y, 0);
          pushFrame(Math.max(0, first.t - eps), first.x, first.y, 0);
        }
        pushFrame(first.t, first.x, first.y, 1);
      } else {
        pushFrame(Math.max(0, first.t - eps), first.x, first.y, 0);
        pushFrame(first.t, first.x, first.y, 1);
      }

      for (let pi = 1; pi < pts.length - 1; pi++) {
        pushFrame(pts[pi].t, pts[pi].x, pts[pi].y, null);
      }

      pushFrame(last.t, last.x, last.y, 1);
      pushFrame(Math.min(totalTicks, last.t + eps), last.x, last.y, 0);

      if (li === lifespans.length - 1 && last.t + eps < totalTicks) {
        pushFrame(totalTicks, last.x, last.y, 0);
      }
    }
  }

  // Merge identical consecutive declarations into comma-grouped selectors where possible
  const body = frames.map((f) => `${f.pct}{${f.props}}`).join("");
  return `@keyframes ${kfName}{${body}}`;
}

function buildCellKeyframes(kfName, events, totalTicks) {
  if (!events || events.length === 0) return null;

  const sorted = events.slice().sort((a, b) => a.t - b.t);
  let curLevel = 0;
  const frames = [];

  const colorOf = (lvl) => (lvl > 0 ? `var(--c${lvl})` : "var(--ce)");
  const push = (t, lvl) => {
    const clamped = Math.max(0, Math.min(totalTicks, t));
    const pct = fmtPct(clamped, totalTicks);
    const fill = colorOf(lvl);
    if (frames.length > 0 && frames[frames.length - 1].pct === pct) {
      frames[frames.length - 1].fill = fill;
    } else {
      frames.push({ pct, fill });
    }
  };

  if (sorted[0].type === "init" && sorted[0].t === 0) {
    curLevel = sorted[0].level;
    push(0, curLevel);
  } else {
    push(0, 0);
  }

  for (const ev of sorted) {
    if (ev.type === "init") continue;
    if (ev.type === "eat") {
      // Crisp chomp as snake head sweeps over the cell
      push(Math.max(0, ev.t - 0.15), curLevel);
      curLevel = 0;
      push(Math.min(totalTicks, ev.t + 0.15), 0);
    } else if (ev.type === "spawn") {
      // Smooth 280ms pop-in color transition when new green cell spawns
      push(Math.max(0, ev.t - 2.8), curLevel);
      curLevel = ev.level;
      push(Math.min(totalTicks, ev.t), curLevel);
    }
  }

  push(totalTicks, curLevel);

  // Deduplicate redundant middle frames with identical fill on both neighbors
  const compact = [];
  for (let i = 0; i < frames.length; i++) {
    if (
      i > 0 &&
      i < frames.length - 1 &&
      frames[i].fill === frames[i - 1].fill &&
      frames[i].fill === frames[i + 1].fill
    ) {
      continue;
    }
    compact.push(frames[i]);
  }

  if (compact.length <= 1) return null;
  const body = compact.map((f) => `${f.pct}{fill:${f.fill}}`).join("");
  return `@keyframes ${kfName}{${body}}`;
}

function lerpColor(rgbA, rgbB, t) {
  const r = Math.round(rgbA[0] + (rgbB[0] - rgbA[0]) * t);
  const g = Math.round(rgbA[1] + (rgbB[1] - rgbA[1]) * t);
  const b = Math.round(rgbA[2] + (rgbB[2] - rgbA[2]) * t);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b
    .toString(16)
    .padStart(2, "0")}`;
}

/**
 * Render the simulated two-stage snake animation to a self-contained pure SVG string.
 */
export function renderSvg(sim, themeName = "light") {
  const theme = THEMES[themeName] || THEMES.light;
  const { config, grid, intro, loop, maxSnakeLen } = sim;
  const pitch = config.cellSize + config.cellGap; // 16px
  const pad = config.padding;
  const gridW = grid.width * pitch;
  const gridH = grid.height * pitch;
  const vbX = -pad;
  const vbY = -pad;
  const vbW = gridW + pad * 2;
  const vbH = gridH + pad * 2;

  const introMs = intro.tick * config.tickMs;
  const loopMs = loop.tick * config.tickMs;

  const cssParts = [];
  cssParts.push(
    `:root{--cb:${theme.border};--ce:${theme.empty};--c0:${theme.levels[0]};--c1:${theme.levels[1]};--c2:${theme.levels[2]};--c3:${theme.levels[3]};--c4:${theme.levels[4]}}`
  );
  cssParts.push(
    `.c{shape-rendering:geometricPrecision;fill:var(--ce);stroke-width:1px;stroke:var(--cb);width:${config.cellSize}px;height:${config.cellSize}px}`
  );
  cssParts.push(`.s{shape-rendering:geometricPrecision}`);

  // Build cell keyframes & SVG rects
  const cellRects = [];
  let cellAnimIdx = 0;

  for (const c of grid.cells) {
    const introEvs = intro.cellEvents.get(c.key);
    const loopEvs = loop.cellEvents.get(c.key);
    const introKf = buildCellKeyframes(`ci${cellAnimIdx}`, introEvs, intro.tick);
    const loopKf = buildCellKeyframes(`cl${cellAnimIdx}`, loopEvs, loop.tick);

    const anims = [];
    if (introKf) {
      cssParts.push(introKf);
      anims.push(`ci${cellAnimIdx} ${introMs}ms linear 0s 1 forwards`);
    }
    if (loopKf) {
      cssParts.push(loopKf);
      anims.push(`cl${cellAnimIdx} ${loopMs}ms linear ${introMs}ms infinite`);
    }

    let cls = "c";
    if (anims.length > 0) {
      const cname = `a${cellAnimIdx}`;
      cls = `c ${cname}`;
      cssParts.push(`.${cname}{animation:${anims.join(",")}}`);
      cellAnimIdx++;
    }

    const rx = c.x * pitch + config.cellGap / 2;
    const ry = c.y * pitch + config.cellGap / 2;
    cellRects.push(`<rect class="${cls}" x="${rx}" y="${ry}" rx="2" ry="2"/>`);
  }

  // Build snake segment keyframes & SVG rects (draw tail -> head so segment k-1 always occludes segment k)
  const snakeRects = [];
  for (let k = maxSnakeLen - 1; k >= 0; k--) {
    const alwaysVis = k < config.initLen;
    const introLs = intro.lifespans[k] || [];
    const loopLs = loop.lifespans[k] || [];

    const introKf = buildSegmentKeyframes(`si${k}`, introLs, intro.tick, pitch, alwaysVis);
    const loopKf = buildSegmentKeyframes(`sl${k}`, loopLs, loop.tick, pitch, alwaysVis);

    const anims = [];
    if (introKf) {
      cssParts.push(introKf);
      anims.push(`si${k} ${introMs}ms linear 0s 1 forwards`);
    }
    if (loopKf) {
      cssParts.push(loopKf);
      anims.push(`sl${k} ${loopMs}ms linear ${introMs}ms infinite`);
    }

    // Smooth monotonically non-increasing segment size (head 14px -> tail 9.6px)
    // Guarantees segment k-1 >= segment k so birth/retraction underneath k-1 is 100% seamless!
    let segSize;
    if (k === 0) segSize = 14.0;
    else if (k === 1) segSize = 12.8;
    else {
      const denom = Math.max(1, maxSnakeLen - 2);
      const frac = (k - 2) / denom;
      segSize = Number((12.2 - frac * 2.6).toFixed(2));
    }
    const offset = Number(((pitch - segSize) / 2).toFixed(2));
    const radius = Number((segSize * 0.31).toFixed(2));
    const colorFrac = maxSnakeLen <= 1 ? 0 : k / (maxSnakeLen - 1);
    const segFill = lerpColor(theme.snakeHead, theme.snakeTail, colorFrac);

    const baseOpacity = alwaysVis ? "" : "opacity:0;";
    cssParts.push(
      `.s${k}{fill:${segFill};${baseOpacity}animation:${anims.join(",")}}`
    );
    snakeRects.push(
      `<rect class="s s${k}" x="${offset}" y="${offset}" width="${segSize}" height="${segSize}" rx="${radius}" ry="${radius}"/>`
    );
  }

  return [
    `<svg viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="${vbW}" height="${vbH}" xmlns="http://www.w3.org/2000/svg">`,
    `<desc>Custom bounded growing GitHub contribution snake</desc>`,
    `<style>${cssParts.join("")}</style>`,
    cellRects.join(""),
    snakeRects.join(""),
    `</svg>`,
  ].join("");
}

function parseCliArgs(argv) {
  const args = {
    user: process.env.GITHUB_REPOSITORY_OWNER || "Heluowen",
    outDir: "dist",
    seed: null,
    preview: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if ((a === "--user" || a === "-u") && argv[i + 1]) args.user = argv[++i];
    else if ((a === "--out" || a === "-o") && argv[i + 1]) args.outDir = argv[++i];
    else if (a === "--seed" && argv[i + 1]) args.seed = argv[++i];
    else if (a === "--preview") args.preview = true;
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv);
  console.log(`[snake] Fetching GitHub contribution calendar for "${args.user}"...`);
  const grid = await fetchContributionGrid(args.user, process.env.GITHUB_TOKEN);
  const realGreenCount = grid.cells.filter((c) => c.level > 0).length;
  console.log(
    `[snake] Grid loaded: ${grid.width}x${grid.height} (${grid.cells.length} valid cells, ${realGreenCount} green cells, latest=${grid.latestDate})`
  );

  const sim = simulateTwoStage(grid, {
    username: args.user,
    seed: args.seed || undefined,
  });

  const lightSvg = renderSvg(sim, "light");
  const darkSvg = renderSvg(sim, "dark");

  fs.mkdirSync(args.outDir, { recursive: true });
  const lightPath = path.join(args.outDir, "github-contribution-grid-snake.svg");
  const darkPath = path.join(args.outDir, "github-contribution-grid-snake-dark.svg");
  fs.writeFileSync(lightPath, lightSvg, "utf8");
  fs.writeFileSync(darkPath, darkSvg, "utf8");

  const introSec = ((sim.intro.tick * sim.config.tickMs) / 1000).toFixed(1);
  const loopSec = ((sim.loop.tick * sim.config.tickMs) / 1000).toFixed(1);
  console.log(`[snake] Intro (real graph): ${introSec}s | peak len=${sim.intro.stats.rounds[0].peakLen} | wander=${(sim.intro.stats.rounds[0].wanderTicks * sim.config.tickMs / 1000).toFixed(1)}s`);
  console.log(`[snake] Loop (${sim.config.randomRounds} random batches): ${loopSec}s | max len=${sim.maxSnakeLen}`);
  console.log(`[snake] Out-of-bounds moves: intro=${sim.intro.stats.outOfBoundsCount}, loop=${sim.loop.stats.outOfBoundsCount}`);
  console.log(`[snake] Self-collisions: intro=${sim.intro.stats.selfCollisionCount}, loop=${sim.loop.stats.selfCollisionCount}`);
  console.log(`[snake] Written:`);
  console.log(`  - ${lightPath} (${(Buffer.byteLength(lightSvg) / 1024).toFixed(1)} KB)`);
  console.log(`  - ${darkPath} (${(Buffer.byteLength(darkSvg) / 1024).toFixed(1)} KB)`);

  if (args.preview) {
    const previewHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Heluowen Custom Snake Preview</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; background: #0d1117; color: #e6edf3; }
    .card { border-radius: 12px; padding: 20px; margin-bottom: 24px; border: 1px solid #30363d; }
    .card.light { background: #ffffff; color: #1f2328; border-color: #d0d7de; }
    .card.dark { background: #0d1117; }
    .meta { font-size: 13px; opacity: 0.85; margin-bottom: 12px; display: flex; gap: 16px; flex-wrap: wrap; }
    img { max-width: 100%; height: auto; display: block; }
    button { padding: 6px 14px; border-radius: 6px; border: 1px solid #30363d; background: #21262d; color: #e6edf3; cursor: pointer; }
    #timer { font-variant-numeric: tabular-nums; font-weight: 600; color: #a855f7; }
  </style>
</head>
<body>
  <div class="meta">
    <span>⏱️ 已播放：<span id="timer">0.0s</span></span>
    <span>📍 Intro(真实图): ${introSec}s</span>
    <span>🔁 Loop(${sim.config.randomRounds}轮随机): ${loopSec}s</span>
    <span>🐍 最大长度: ${sim.maxSnakeLen} 节</span>
    <button onclick="reloadImgs()">🔄 重新播放</button>
  </div>
  <div class="card dark">
    <h3>Dark Theme (模拟 GitHub README &lt;img&gt;)</h3>
    <img id="img-dark" src="./github-contribution-grid-snake-dark.svg" alt="dark snake" />
  </div>
  <div class="card light">
    <h3>Light Theme (模拟 GitHub README &lt;img&gt;)</h3>
    <img id="img-light" src="./github-contribution-grid-snake.svg" alt="light snake" />
  </div>
  <script>
    let start = performance.now();
    function tick() {
      const s = ((performance.now() - start) / 1000).toFixed(1);
      document.getElementById('timer').textContent = s + 's';
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
    function reloadImgs() {
      const q = '?t=' + Date.now();
      document.getElementById('img-dark').src = './github-contribution-grid-snake-dark.svg' + q;
      document.getElementById('img-light').src = './github-contribution-grid-snake.svg' + q;
      start = performance.now();
    }
  </script>
</body>
</html>`;
    const previewPath = path.join(args.outDir, "preview.html");
    fs.writeFileSync(previewPath, previewHtml, "utf8");
    console.log(`  - ${previewPath}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`[snake] Fatal error:`, err);
    process.exit(1);
  });
}
