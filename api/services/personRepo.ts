/**
 * 人物档案仓储（Repository）
 *
 * 与 chatRepo 相同的设计：隔离存储实现，后续换数据库只改文件底部一行。
 */
import fs from 'fs';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import type { Person, CreatePersonInput, PersonProfilePatch } from './personTypes.js';
import type { RelationshipStage } from './analysis/types.js';
import { writeJsonAtomic } from '../data/jsonFile.js';

/** 头像配色数量（前端按 colorIndex 取色） */
const AVATAR_COLORS = 8;

export interface PersonRepository {
  list(userId: string): Promise<Person[]>;
  get(userId: string, id: string): Promise<Person | null>;
  create(userId: string, input: CreatePersonInput): Promise<Person>;
  update(userId: string, id: string, patch: Partial<Pick<Person, 'name' | 'note' | 'source' | 'meetCount' | 'goal'>>): Promise<Person | null>;
  /** 回写画像（分析后调用） */
  applyProfile(userId: string, id: string, patch: PersonProfilePatch): Promise<Person | null>;
  /** 累加消息数与活跃时间 */
  touch(userId: string, id: string, delta?: number): Promise<void>;
  remove(userId: string, id: string): Promise<boolean>;
}

const dataDir = path.join(process.cwd(), 'data');

/** 日期字段从 JSON 恢复 */
function reviveDate(v: unknown, fallback = new Date()): Date {
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function revivePerson(raw: Record<string, unknown>): Person {
  return {
    ...(raw as unknown as Person),
    lastActiveAt: reviveDate(raw.lastActiveAt),
    createdAt: reviveDate(raw.createdAt),
    updatedAt: reviveDate(raw.updatedAt),
  };
}

/** 取名字首字作为头像文字（中文取第一个字，英文取首字母大写） */
function avatarOf(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed[0].toUpperCase() : '?';
}

/**
 * JSON 文件实现
 *
 * 每个用户一个独立文件（persons-{userId}.json），
 * 避免所有用户共用一个文件导致的写放大与串号风险。
 */
class FilePersonRepository implements PersonRepository {
  private file(userId: string): string {
    // userId 做文件名需要过滤非法字符
    const safe = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(dataDir, `persons-${safe}.json`);
  }

  private read(userId: string): Person[] {
    const file = this.file(userId);
    if (!fs.existsSync(file)) return [];
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
        .map(revivePerson);
    } catch {
      console.error(`[persons] 读取失败，视为空: ${file}`);
      return [];
    }
  }

  private write(userId: string, list: Person[]): void {
    const file = this.file(userId);
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
    writeJsonAtomic(file, list);
  }

  async list(userId: string): Promise<Person[]> {
    return this.read(userId).sort((a, b) => b.lastActiveAt.getTime() - a.lastActiveAt.getTime());
  }

  async get(userId: string, id: string): Promise<Person | null> {
    return this.read(userId).find(p => p.id === id) ?? null;
  }

  async create(userId: string, input: CreatePersonInput): Promise<Person> {
    const list = this.read(userId);
    const now = new Date();
    const meetCount = typeof input.meetCount === 'number' && input.meetCount >= 0
      ? Math.floor(input.meetCount)
      : undefined;
    const person: Person = {
      id: uuidv4(),
      userId,
      name: input.name.trim().slice(0, 20) || '未命名',
      note: input.note?.trim().slice(0, 200),
      source: input.source?.trim().slice(0, 40) || undefined,
      meetCount,
      goal: input.goal?.trim().slice(0, 60) || undefined,
      avatarText: avatarOf(input.name),
      colorIndex: list.length % AVATAR_COLORS,
      profile: null,
      // 新认识的人默认从"陌生"起步
      stage: '陌生' satisfies RelationshipStage,
      stageReason: '新建档案，尚未分析',
      signals: null,
      messageCount: 0,
      lastActiveAt: now,
      createdAt: now,
      updatedAt: now,
    };
    list.unshift(person);
    this.write(userId, list);
    return person;
  }

  async update(
    userId: string,
    id: string,
    patch: Partial<Pick<Person, 'name' | 'note' | 'source' | 'meetCount' | 'goal'>>,
  ): Promise<Person | null> {
    const list = this.read(userId);
    const person = list.find(p => p.id === id);
    if (!person) return null;
    if (patch.name !== undefined) {
      person.name = patch.name.trim().slice(0, 20) || person.name;
      person.avatarText = avatarOf(person.name);
    }
    if (patch.note !== undefined) person.note = patch.note.trim().slice(0, 200);
    // P1-6 建档字段：空串视为清除（与 Self 的 mbti 处理一致）
    if (patch.source !== undefined) person.source = patch.source.trim().slice(0, 40) || undefined;
    if (patch.goal !== undefined) person.goal = patch.goal.trim().slice(0, 60) || undefined;
    if (patch.meetCount !== undefined) {
      person.meetCount = typeof patch.meetCount === 'number' && patch.meetCount >= 0
        ? Math.floor(patch.meetCount)
        : undefined;
    }
    person.updatedAt = new Date();
    this.write(userId, list);
    return person;
  }

  async applyProfile(userId: string, id: string, patch: PersonProfilePatch): Promise<Person | null> {
    const list = this.read(userId);
    const person = list.find(p => p.id === id);
    if (!person) return null;

    if (patch.profile) person.profile = patch.profile;
    if (patch.stage) person.stage = patch.stage;
    if (patch.stageReason !== undefined) person.stageReason = patch.stageReason;
    if (patch.signals) person.signals = patch.signals;
    if (patch.lastStrategyLabel !== undefined) person.lastStrategyLabel = patch.lastStrategyLabel;

    person.lastActiveAt = new Date();
    person.updatedAt = new Date();
    this.write(userId, list);
    return person;
  }

  async touch(userId: string, id: string, delta = 1): Promise<void> {
    const list = this.read(userId);
    const person = list.find(p => p.id === id);
    if (!person) return;
    person.messageCount += delta;
    person.lastActiveAt = new Date();
    person.updatedAt = new Date();
    this.write(userId, list);
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const list = this.read(userId);
    const next = list.filter(p => p.id !== id);
    if (next.length === list.length) return false;
    this.write(userId, next);
    return true;
  }
}

/** 当前实现；换数据库时替换这一行 */
export const personRepo: PersonRepository = new FilePersonRepository();
