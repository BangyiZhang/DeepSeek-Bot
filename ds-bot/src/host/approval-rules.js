// "Always allow" rules for shell commands (docs/plans/2026-11-18-approval-rules.md). A
// rule is the user's, kept on one Bot, and covers one exact command. Folders are not
// rules: "Always allow" on a file escalation adds the folder to the Bot's or group's
// extra folders (extra-folders.js), and the folder rules saved before that move there.
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute } from 'node:path'
import { within } from './folders.js'
import { MAX_EXTRA_DIRS } from './extra-folders.js'

const SHELL_TOOLS = new Set(['bash', 'pwsh'])

export const RULES_MAX = 50
export const TIMEOUT_DEFAULT_MIN = 10
export const TIMEOUT_CHOICES = [0, 5, 10, 30, 60]

/** The minutes an approval may wait before it is rejected, 0 for never. */
export function timeoutMinutes(prefs) {
  const value = prefs?.approvalTimeout
  return TIMEOUT_CHOICES.includes(value) ? value : TIMEOUT_DEFAULT_MIN
}

/**
 * What one approval asks about, from the tool call's arguments: a shell tool's command.
 * Undefined for every other tool.
 * @param {string} tool
 * @param {Record<string, unknown>} args
 * @returns {{ kind: 'command', tool: string, command: string } | undefined}
 */
export function askOf(tool, args) {
  if (!SHELL_TOOLS.has(tool)) return undefined
  const command = [args?.command, args?.cmd].find(value => typeof value === 'string' && value.trim() !== '')
  return command === undefined ? undefined : { kind: 'command', tool, command }
}

/** The rule "Always allow" would save for this ask, as the card shows it. */
export function offerOf(ask) {
  return ask?.kind === 'command' ? { kind: 'command', tool: ask.tool, command: ask.command } : undefined
}

/** Whether a saved rule covers this ask. */
export function ruleCovers(rule, ask) {
  return rule?.kind === 'command' && ask?.kind === 'command' && rule.tool === ask.tool && rule.command === ask.command
}

/** A new rule for a Bot from an offer, newest last; an equal rule is kept, not doubled. */
export function addRule(rules, offer, at = Date.now()) {
  const list = Array.isArray(rules) ? rules : []
  if (list.some(rule => ruleCovers(rule, offer))) return list
  return [...list, { id: randomUUID(), kind: 'command', tool: offer.tool, command: offer.command, at }].slice(-RULES_MAX)
}

/**
 * LEGACY: a Bot's folder rules become extra folders, the one place a folder is always
 * allowed. A folder the extra folders refuse (a disk root, the home folder or above it,
 * a private Bot's, past the limit) is dropped, so the next write there asks again.
 * Returns whether the Bot changed.
 */
export function foldFolderRules(bot, home) {
  const rules = Array.isArray(bot?.approvalRules) ? bot.approvalRules : undefined
  if (!rules?.some(rule => rule?.kind !== 'command')) return false
  const dirs = Array.isArray(bot.extraDirs) ? [...bot.extraDirs] : []
  for (const rule of rules) {
    const folder = rule?.kind === 'folder' ? rule.folder : undefined
    if (typeof folder !== 'string' || !isAbsolute(folder) || dirname(folder) === folder) continue
    if (bot.private === true || within(home, folder) || dirs.includes(folder) || dirs.length >= MAX_EXTRA_DIRS) continue
    dirs.push(folder)
  }
  if (dirs.length > 0) bot.extraDirs = dirs
  const kept = rules.filter(rule => rule?.kind === 'command')
  if (kept.length > 0) bot.approvalRules = kept
  else delete bot.approvalRules
  return true
}
