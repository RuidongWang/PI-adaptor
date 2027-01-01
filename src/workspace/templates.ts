import { crc32, inflateRawSync } from "node:zlib";
import { HostError } from "../errors.js";
import { uuid } from "../util/id.js";
import { obj } from "../server/request-params.js";
import { bot, field, find, invalid, strings, type Board, type Bot, type Input, type Team } from "./state.js";

const fail = (): never => invalid("invalid or unsupported bot or .pibot v3 template");
const decode = (b: Buffer) => new TextDecoder("utf8", { fatal: true }).decode(b);
// Read text from memory only. Never extract, resolve paths, load plugins, or follow URLs in a role.
function files(data: Buffer): Map<string, string> {
  if (!data.length || data.length > 384 * 1024) fail();
  if (data.readUInt16LE(0) !== 0x4b50) return new Map([["team.json", decode(data)]]);
  const end = data.length - 22;
  if (end < 0 || data.readUInt32LE(end) !== 0x06054b50 || data.readUInt32LE(end + 4) || data.readUInt16LE(end + 20)) fail();
  let at = data.readUInt32LE(end + 16);
  const count = data.readUInt16LE(end + 10);
  if (count > 128 || data.readUInt16LE(end + 8) !== count || at + data.readUInt32LE(end + 12) !== end) fail();
  let total = 0;
  const targets = new Set<string>();
  const result = new Map<string, string>();
  for (let i = 0; i < count; i++) {
    if (data.readUInt32LE(at) !== 0x02014b50) fail();
    const flags = data.readUInt16LE(at + 8), method = data.readUInt16LE(at + 10);
    const size = data.readUInt32LE(at + 24), compressed = data.readUInt32LE(at + 20);
    const length = data.readUInt16LE(at + 28), start = data.readUInt32LE(at + 42);
    const kind = data.readUInt32LE(at + 38) >>> 28;
    if ((flags & 1) || ![0, 8].includes(method) || ![0, 4, 8].includes(kind) || (total += size) > 524288 || size > 131072) fail();
    const name = decode(data.subarray(at + 46, at + 46 + length));
    const path = name.replace(/\/$/, "").normalize("NFC");
    if (!path || path.length > 300 || /[:\\\x00-\x1f]/.test(path) || path.split("/").length > 8 ||
        path.split("/").some(p => !p || p === "." || p === "..") || targets.has(path.toLowerCase())) fail();
    targets.add(path.toLowerCase());
    if (data.readUInt32LE(start) !== 0x04034b50 || data.readUInt16LE(start + 26) !== length ||
        decode(data.subarray(start + 30, start + 30 + length)) !== name || data.readUInt16LE(start + 8) !== method) fail();
    const offset = start + 30 + length + data.readUInt16LE(start + 28);
    if (offset + compressed > data.readUInt32LE(end + 16)) fail();
    const stored = data.subarray(offset, offset + compressed);
    const bytes = method === 8 ? inflateRawSync(stored, { maxOutputLength: size + 1 }) : stored;
    if (bytes.length !== size || crc32(bytes) !== data.readUInt32LE(at + 16)) fail();
    if (/(^|\/)(team|bot)\.json$/.test(path) || path.endsWith("/SKILL.md")) result.set(path, decode(bytes));
    at += 46 + length + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
  }
  if (at !== end) fail();
  return result;
}
function localized(value: unknown, lang: string) {
  if (!value) return "";
  if (typeof value === "string") return value;
  const dict = obj(value);
  return field(dict[lang] || dict.zh || dict.en, 8192, true);
}
// Optional suggestions are previewed but cannot grant rights. Never weaken a mandatory rule.
function checkRequirements(value: Input) {
  if (["requiredPermissions", "requiredTools", "contract", "pibot-contract", "requiredCapabilities"].some(k => value[k])) {
    throw new HostError("CAPABILITY_UNAVAILABLE", "模板包含无法满足的强制权限、能力或验收契约");
  }
}
export type Template = { bots: Bot[]; teams: Team[]; warnings: string[] };
// A standalone PI Bot is a plain role definition. Use the same validation and permission checks as a team member.
function manifest(raw: Input): Input {
  if (raw.format !== undefined || raw.bots !== undefined || raw.groups !== undefined || raw.version !== undefined) return raw;
  if (raw.name === undefined || (raw.prompt === undefined && raw.systemPrompt === undefined)) return fail();
  if ((raw.prompt !== undefined && raw.systemPrompt !== undefined) || (raw.skill !== undefined && raw.skillText !== undefined)) return fail();
  const member = { ...raw, ref: raw.ref ?? "bot", systemPrompt: raw.systemPrompt ?? raw.prompt, skillText: raw.skillText ?? raw.skill };
  return { format: "pibot-team", version: 3, bots: [member], groups: [] };
}
export function preview(p: Input): Template {
  try {
    const input = files(Buffer.from(field(p.archive, 524288), "base64"));
    const manifests = [...input.keys()].filter(key => /^(?:[^/]+\/)?(?:team|bot)\.json$/.test(key));
    if (manifests.length !== 1) fail();
    const name = manifests[0]!;
    const root = name.slice(0, name.lastIndexOf("/") + 1);
    const doc = manifest(obj(JSON.parse(input.get(name)!)));
    if (doc.format !== "pibot-team" || doc.version !== 3 || !Array.isArray(doc.bots) || !doc.bots.length || doc.bots.length > 12 ||
        !Array.isArray(doc.groups) || doc.groups.length > 8) return fail();
    checkRequirements(doc);
    const lang = p.language === "en" ? "en" : "zh";
    const warnings = new Set(["仅导入角色、技能文本和团队分工。同名助手或团队会创建副本，模型与授权不随模板导入。"]);
    const bots = doc.bots.map(raw => {
      const b = obj(raw);
      const ref = field(b.ref);
      if (!/^[\w-]+$/.test(ref)) return fail();
      checkRequirements(b);
      if (b.permissionOverrides || b.autoCheck) warnings.add(ref + "：忽略外部工具授权和自动执行配置。");
      if (b.model || b.thinkingLevel) warnings.add(ref + "：请在当前主机重新选择模型和思考强度。");
      if (b.needs && Object.values(obj(b.needs)).some(Boolean)) throw new HostError("CAPABILITY_UNAVAILABLE", "仅支持纯文本角色");
      const folders = new Set<string>();
      const skills = [field(b.skillText, 16384, true)];
      if (b.skills && !Array.isArray(b.skills)) fail();
      for (const entry of (b.skills ?? []) as unknown[]) {
        const s = obj(entry);
        const folder = field(s.folder);
        if (!/^[\w-]+$/.test(folder) || folders.has(folder.toLowerCase())) fail();
        folders.add(folder.toLowerCase());
        if (s.enabled === false && !s.required) continue;
        if (s.enabled === false) fail();
        checkRequirements(s);
        const prefix = `${root}skills/${ref}/${folder}/`;
        const value = input.get(`${prefix}${lang}/SKILL.md`) ?? input.get(`${prefix}SKILL.md`);
        if (!value) {
          if (s.required) fail();
          warnings.add(`缺少技能文本：${folder}`);
        } else skills.push(value);
      }
      const skill = skills.filter(Boolean).join("\n\n");
      if (/pibot-contract\s*:/i.test(skill)) throw new HostError("CAPABILITY_UNAVAILABLE", "此技能要求自动验收契约，不能降级为普通文本");
      return bot({ name: localized(b.name, lang), prompt: [localized(b.systemPrompt, lang), localized(b.norms, lang)].filter(Boolean).join("\n"), skill }, ref);
    });
    if (new Set(bots.map(b => b.id)).size !== bots.length) fail();
    const teams = doc.groups.map(raw => {
      const g = obj(raw);
      const members = strings(g.members, 6);
      if (members.length < 2) fail();
      const coordinator = field(g.coordinator);
      checkRequirements(g);
      if (!members.includes(coordinator) || !members.every(ref => bots.some(b => b.id === ref))) fail();
      return { id: uuid(), version: 1, name: field(localized(g.name, lang), 64), coordinator, members };
    });
    return { bots, teams, warnings: [...warnings] };
  } catch (error) {
    if (error instanceof HostError && error.code === "CAPABILITY_UNAVAILABLE") throw error;
    return fail();
  }
}
export function install(board: Board, template: Template) {
  const refs = new Map(template.bots.map(b => [b.id, uuid()]));
  board.bots.unshift(...template.bots.map(b => ({ ...b, id: refs.get(b.id)! })));
  board.teams.unshift(...template.teams.map(t => ({ ...t, coordinator: refs.get(t.coordinator)!, members: t.members.map(m => refs.get(m)!) })));
}
export function portable(board: Board, teamId: string) {
  const team = find(board.teams, teamId);
  const bots = team.members.map(id => {
    const b = find(board.bots, id);
    return { ref: b.id, name: { zh: b.name }, systemPrompt: { zh: b.prompt }, skillText: b.skill };
  });
  return JSON.stringify({ format: "pibot-team", version: 3, bots, groups: [{ name: { zh: team.name }, members: team.members, coordinator: team.coordinator }] });
}
