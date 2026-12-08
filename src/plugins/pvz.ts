import type { Fields } from '../storage.ts';
type Tap = { action: 'click'; x: number; y: number };
const click = (x: number, y: number): Tap => ({ action: 'click', x: Math.round(x), y: Math.round(y) });
const roles = {
  sun: /向日葵|阳光菇|生产阳光/,
  fire: /射手|胆小菇|小喷菇|大喷菇|投手|杨桃|火炬树桩/,
  wall: /坚果|地刺/,
  burst: /炸弹|火爆辣椒|地雷|倭瓜/,
};
export function planBoard(state: Fields, width: number, height: number, cfg: Fields, level: string): Tap[] {
  const buttons = (state.buttons || []) as Fields[];
  const findButton = (names: RegExp) =>
    buttons
      .filter((b) => names.test(String(b.name)) && Number.isFinite(b.x) && Number.isFinite(b.y))
      .map((b) => click(b.x, b.y));
  if (state.screen === 'win') return cfg.PVZ_AUTO_RESTART ? findButton(/下一|继续|确定/).slice(0, 1) : [];
  if (state.screen === 'lose') return cfg.PVZ_AUTO_RESTART ? findButton(/重玩|再来|确定/).slice(0, 1) : [];
  if (state.screen === 'paused') return findButton(/继续|resume/i).slice(0, 1);
  if (state.screen === 'seed_select')
    return [...findButton(/向日葵|豌豆射手|坚果|樱桃/), ...findButton(/开始|确认|OK/).slice(0, 1)];
  if (state.screen === 'level_select') {
    const id = level.match(/\d+[-－]\d+/)?.[0];
    if (id) {
      const b = buttons.find((b) => String(b.name).includes(id));
      if (b) return [click(b.x, b.y)];
    }
    return findButton(/\d+[-－]\d+|开始|冒险/).slice(0, 1);
  }
  if (state.screen === 'menu') return findButton(/开始|冒险/).slice(0, 1);
  if (state.screen !== 'battle') return [];
  const cards = (state.cards || []) as Fields[],
    plants = (state.plants || []) as Fields[];
  const zombies = ((state.zombies || []) as Fields[])
    .filter((z) => z.row >= 1 && z.row <= 5 && Number.isFinite(z.x))
    .sort((a, b) => a.x - b.x);
  const threatened = [...new Set(zombies.map((z) => Number(z.row)))],
    rows = [...new Set([...threatened, 1, 2, 3, 4, 5])];
  const w = Number(cfg.PVZ_REF_SIZE?.[0] || 640),
    h = Number(cfg.PVZ_REF_SIZE?.[1] || 480);
  const card0 = cfg.PVZ_BANK_CARD0 || [68, 48],
    rx = cfg.PVZ_COLS_X || [78, 144, 210, 276, 342, 409, 475, 542, 608],
    ry = cfg.PVZ_ROWS_Y || [117, 175, 233, 291, 350];
  function plant(role: RegExp, order: number[], columns: number[]) {
    const card = cards.findIndex(
      (c) =>
        role.test(c.name) && c.ready !== false && !(Number.isFinite(state.sun) && Number(c.cost) > state.sun),
    );
    if (card < 0) return [];
    for (const row of order)
      for (const col of columns) {
        if (col < 0 || col > 8 || plants.some((p) => Number(p.row) === row && Number(p.col) === col + 1))
          continue;
        return [
          click(((card0[0] + card * (cfg.PVZ_BANK_DX || 41)) * width) / w, (card0[1] * height) / h),
          click((rx[col] * width) / w, (ry[row - 1] * height) / h),
        ];
      }
    return [];
  }
  const count = (role: RegExp, row?: number) =>
    plants.filter((p) => role.test(p.name) && (row === undefined || Number(p.row) === row)).length;
  for (const z of zombies) {
    const x = (z.x * 800) / width,
      col = Math.floor(x / 80);
    if (x <= 200) {
      const act = plant(roles.burst, [z.row], [col, col + 1]);
      if (act.length) return act;
    }
    if (x <= 360 && count(roles.fire, z.row) < 2) {
      const act = plant(roles.fire, [z.row], [2, 1, 3, 0, 4]);
      if (act.length) return act;
    }
  }
  if (zombies.length && count(roles.fire) < 2 * threatened.length) {
    const act = plant(roles.fire, rows, [4, 3, 5, 6]);
    if (act.length) return act;
  }
  if (count(roles.sun) < 6 && (state.sun == null || state.sun >= 150)) {
    const act = plant(roles.sun, rows, [0, 1, 2, 3]);
    if (act.length) return act;
  }
  if (count(roles.fire) < 8) {
    const act = plant(roles.fire, rows, [3, 4, 2, 5]);
    if (act.length) return act;
  }
  return plant(roles.wall, threatened, [6, 5, 7]);
}
export function suns(rgba: Buffer, width: number, height: number, minArea = 300, maxArea = 5000): Tap[] {
  const mask = new Uint8Array(width * height),
    scale = width / 800;
  for (let y = Math.round((120 * height) / 600); y < (470 * height) / 600; y++)
    for (let x = Math.round(80 * scale); x < width; x++) {
      const i = (y * width + x) * 4,
        r = rgba[i],
        g = rgba[i + 1],
        b = rgba[i + 2],
        max = Math.max(r, g, b),
        delta = max - Math.min(r, g, b);
      if (max < 150 || delta / max < 90 / 255 || !delta) continue;
      const hue =
        max === r
          ? 60 * ((g - b) / delta)
          : max === g
            ? 60 * ((b - r) / delta + 2)
            : 60 * ((r - g) / delta + 4);
      if (hue >= 36 && hue <= 70) mask[i / 4] = 1;
    }
  const queue = new Int32Array(width * height),
    out: Tap[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start]) continue;
    let tail = 1,
      sx = 0,
      sy = 0,
      minX = width,
      maxX = 0,
      minY = height,
      maxY = 0;
    mask[start] = 0;
    queue[0] = start;
    for (let j = 0; j < tail; j++) {
      const i = queue[j],
        x = i % width,
        y = Math.floor(i / width);
      sx += x;
      sy += y;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx,
            ny = y + dy,
            n = ny * width + nx;
          if (nx >= 0 && nx < width && ny >= 0 && ny < height && mask[n]) {
            mask[n] = 0;
            queue[tail++] = n;
          }
        }
    }
    if (
      tail >= minArea * scale * scale &&
      tail <= maxArea * scale * scale &&
      maxX - minX < 90 * scale &&
      maxY - minY < 90 * scale
    )
      out.push(click(sx / tail, sy / tail));
  }
  return out;
}
