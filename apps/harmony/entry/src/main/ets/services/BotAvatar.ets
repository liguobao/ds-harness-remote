/**
 * Bot 头像：按 bot id 确定性生成的角色。
 *
 * 与 Android `screens/bot/avatar.tsx` 同一套算法与数据：形状/配色都由 id 哈希决定，
 * 所以同一个 bot 在安卓、DSH desktop 和鸿蒙上长得一样。
 * 角色路径与配色来自 DeepSeek-Bot v0.2.0–v0.4.1（Apache-2.0，见 rawfile/bot/LICENSE）。
 *
 * ArkUI 没有 SVG 蒙版，Android 是把眼睛从 body 上「挖空」露出底色；
 * 这里改成先画 body、再用背景色画眼睛，视觉等价。
 */
import { util } from '@kit.ArkTS';
import { common } from '@kit.AbilityKit';
import { logWarn } from '../util/Log';

class Character {
  body: string = '';
  shade: string = '';
  light: string = '';
  /** [x, y, w, h, tilt] —— 与 Android 的 eyes 元组一致。 */
  eyes: number[][] = [];
}

/** 与 Android 完全一致的形状候选顺序（只影响哈希落点，顺序不能改）。 */
const SHAPES: string[] = ['star', 'moon', 'cloud', 'octopus', 'spark', 'bear', 'puppy', 'sprout',
  'bloom', 'squircle', 'gumdrop', 'peanut', 'bunny', 'kitty', 'acorn'];
const SHAPE_ALIASES: Map<string, string> = new Map<string, string>([
  ['zed', 'bear'], ['wave', 'octopus'], ['hex', 'bloom'], ['cushion', 'squircle'],
  ['dolphin', 'whale'], ['turtle', 'acorn'], ['crab', 'octopus'], ['puffer', 'cloud'],
  ['jelly', 'octopus'], ['starfish', 'star'], ['seahorse', 'whale']
]);
const INK_ALIASES: Map<string, string> = new Map<string, string>([
  ['kimi', 'charcoal'], ['zai', 'graphite'], ['minimax', 'rose'], ['stepfun', 'sky'],
  ['mimo', 'tangerine'], ['qwen', 'cobalt']
]);
const INKS: string[] = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta'];

let characters: Map<string, Character> | undefined = undefined;
let inks: Map<string, string[]> | undefined = undefined;

/** 启动时喂入上下文，之后首次用到头像时惰性解析 rawfile。 */
export function initBotAvatars(context: common.Context): void {
  try {
    const bytes: Uint8Array = context.resourceManager.getRawFileContentSync('bot/characters.json');
    const text: string = util.TextDecoder.create('utf-8').decodeToString(bytes);
    const root: Record<string, Object> = JSON.parse(text) as Record<string, Object>;
    const rawCharacters = root['characters'] as Record<string, Object>;
    const parsedCharacters: Map<string, Character> = new Map<string, Character>();
    for (const key of Object.keys(rawCharacters)) {
      const value = rawCharacters[key] as Record<string, Object>;
      const character = new Character();
      character.body = value['body'] as string;
      character.shade = (value['shade'] as string) ?? '';
      character.light = (value['light'] as string) ?? '';
      const eyes = value['eyes'] as Object[];
      for (const eye of eyes) {
        const tuple = eye as number[];
        character.eyes.push(tuple);
      }
      parsedCharacters.set(key, character);
    }
    const rawInks = root['inks'] as Record<string, Object>;
    const parsedInks: Map<string, string[]> = new Map<string, string[]>();
    for (const key of Object.keys(rawInks)) {
      const tuple = rawInks[key] as string[];
      parsedInks.set(key, tuple);
    }
    characters = parsedCharacters;
    inks = parsedInks;
  } catch (error) {
    logWarn('bot avatar assets unavailable');
  }
}

/** 与 Android 相同的 FNV-1a 变体，保证同一个 id 落到同一个角色。 */
function hash(id: string): number {
  let value: number = 2166136261;
  for (let i: number = 0; i < id.length; i++) {
    value = Math.imul(value ^ id.charCodeAt(i), 16777619);
  }
  return value >>> 0;
}

export class BotAvatarStyle {
  shape: string = 'gumdrop';
  fill: string = '#4D6BFE';
  shade: string = '';
  light: string = '';
  eyes: number[][] = [];
  /** 眼睛用底色画，模拟 Android 的蒙版挖空。 */
  eyeColor: string = '#FFFFFF';
}

/**
 * 解析一个 bot 的头像外观。`avatarShape`/`color` 来自 bot 配置，
 * 为空则由 id 哈希决定——和 Android 的回落顺序一致。
 */
export function botAvatarStyle(id: string, avatarShape: string, color: string,
  dark: boolean, backdrop: string): BotAvatarStyle {
  const seed: number = hash(id);
  let shapeHash: number = Math.imul(seed ^ (seed >>> 16), 73244475);
  shapeHash = Math.imul(shapeHash ^ (shapeHash >>> 13), 3266489909);
  const style = new BotAvatarStyle();
  const selected = SHAPE_ALIASES.get(avatarShape) ?? avatarShape;
  const wanted: string = characters?.has(selected) ? selected : id.length === 0 ? 'gumdrop'
    : SHAPES[((shapeHash ^ (shapeHash >>> 16)) >>> 0) % SHAPES.length];
  const character = characters?.get(wanted) ?? characters?.get('gumdrop');
  style.shape = wanted;
  style.eyes = character !== undefined ? character.eyes : [];
  style.shade = character !== undefined ? character.shade : '';
  style.light = character !== undefined ? character.light : '';

  let t: number = (seed + 1831565813) | 0;
  let n: number = Math.imul(t ^ (t >>> 15), 1 | t);
  n = (n + Math.imul(n ^ (n >>> 7), 61 | n)) ^ n;
  const ink = INK_ALIASES.get(color) ?? color;
  const inkName: string = inks?.has(ink) || /^#[0-9a-f]{6}$/i.test(ink) ? ink : id.length === 0 ? 'black'
    : INKS[Math.floor((((n ^ (n >>> 14)) >>> 0) / 4294967296) * INKS.length)];
  if (/^#[0-9a-f]{6}$/i.test(inkName)) {
    style.fill = inkName;
  } else {
    const pair: string[] | undefined = inks?.get(inkName) ?? inks?.get('deepseek');
    style.fill = pair !== undefined ? pair[dark ? 1 : 0] : '#4D6BFE';
  }
  style.eyeColor = backdrop;
  return style;
}

/** body 路径（按需查表，给 Path 组件用）。 */
export function botAvatarBody(shape: string): string {
  const character = characters?.get(shape) ?? characters?.get('gumdrop');
  return character !== undefined ? character.body : '';
}
