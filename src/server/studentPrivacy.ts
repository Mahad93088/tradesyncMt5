import type { SyncLog } from '../types/index.ts';

const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi;

const BLOCKED_STUDENT_EVENT_PREFIXES = [
  'ADMIN_',
  'MENTOR_',
  'BRIDGE_PARENT_',
  'SECURITY_',
  'COPILOT_',
  'EMERGENCY_',
];

const BLOCKED_STUDENT_EXACT_EVENTS = new Set<string>([
  'BRIDGE_OPEN_QUEUED',
  'BRIDGE_CLOSE_QUEUED',
  'BRIDGE_MODIFY_QUEUED',
  'BRIDGE_TRADE_OPEN_ERROR',
  'BRIDGE_TRADE_CLOSE_ERROR',
  'BRIDGE_TRADE_MODIFY_ERROR',
  'BRIDGE_ACK_PERSISTENCE_ERROR',
  'NO_ACTIVE_CHILDREN',
  'CHILD_BALANCE_PAUSED_SKIPPED',
  'PRE_ACTIVATION_TRADE_SKIPPED',
  'ASSIGNMENT_REJECTED',
  'DEMO_ONLY_SAFETY_BLOCK',
  'UNVERIFIED_OR_STALE_TELEMETRY',
  'TRADER_INACTIVE_SKIPPED',
  'RISK_ENGINE_REJECTED',
  'PARTIAL_CLOSE_REJECTED',
  'SL_TP_MODIFY_SKIPPED',
  'INSTRUCTION_MAX_RETRIES_EXCEEDED',
  'GOLD_CHILD_SYMBOL_UNCONFIGURED',
  'GOLD_SYMBOL_AFFIX_MISMATCH',
  'GOLD_MAPPING_SYMBOL_MISMATCH',
  'GOLD_SYMBOL_MISMATCH',
  'UNVERIFIED_GOLD_SYMBOL',
  'STALE_GOLD_SYMBOL_VERIFICATION',
  'GOLD_CLOSE_SYMBOL_MISMATCH',
  'GOLD_MODIFY_SYMBOL_MISMATCH',
]);

const CHILD_LIFECYCLE_EVENTS_NO_TICKET = new Set<string>([
  'CHILD_BALANCE_PAUSED',
  'CHILD_BALANCE_RESUMED',
  'LOT_SETTINGS_UPDATED',
  'ASSIGNMENT_STATUS_UPDATED',
  'ASSIGNMENT_UNLINKED',
  'BRIDGE_TERMINAL_CONNECTED',
  'TERMINAL_TOKEN_ROTATED',
  'GOLD_SYMBOL_VERIFICATION_INVALIDATED',
]);

export function isStudentRole(caller: {
  isVerifiedAdmin?: boolean;
  profile?: { role?: string | null } | null;
}): boolean {
  return !caller.isVerifiedAdmin && caller.profile?.role !== 'mentor';
}

export function scrubParentTicketReferences(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/\(\s*M#\s*\d+\s*\)/gi, '')
    .replace(/\bMaster\s*M#\s*\d+\b/gi, '')
    .replace(/\bM#\s*\d+\b/gi, '')
    .replace(/\bTS#\s*\d+\b/gi, '')
    .replace(/\bTS-COPY\s*:?\s*#?\s*\d+\b/gi, '')
    .replace(/\b(?:Partial\s+Close|Full\s+Close|Emergency\s+Close|Close|Modify)\s+Parent\s*#?\s*\d+\b/gi, '')
    .replace(/\bEmergency\s+Close\s*#\s*\d+\b/gi, '')
    .replace(/\bParent\s+(?:trade|ticket)\s*#?\s*\d+\b/gi, '')
    .replace(/\bParent\s*#\s*\d+\b/gi, '')
    .replace(/\bparent_?ticket\s*[:=]\s*#?\s*\d+\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s\-:|,/]+|[\s\-:|,/]+$/g, '')
    .trim();
}

export function sanitizeTradeNotesForStudent(notes: unknown): string | null {
  if (typeof notes !== 'string') return null;
  const cleaned = scrubParentTicketReferences(notes);
  return cleaned.length > 0 ? cleaned : null;
}

const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

function sanitizeSuspensionReasonText(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  if (!trimmed) return null;
  if (/Account status changed to suspended by admin\b/i.test(trimmed)) {
    return 'Account status changed to suspended by administrator';
  }
  const scrubbed = trimmed
    .replace(EMAIL_REGEX, '[redacted]')
    .replace(UUID_REGEX, '[redacted]')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return scrubbed.length > 0 ? scrubbed : 'Account suspended by administrator';
}

export function sanitizeTradeRowForStudent<T extends Record<string, any>>(
  trade: T
): Omit<T, 'parent_ticket' | 'parentTicket' | 'parent_account_id' | 'parentAccountId' | 'mapping_id' | 'mappingId'> & {
  notes: string | null;
} {
  const {
    parent_ticket: _dropParentTicket,
    parentTicket: _dropParentTicketCamel,
    parent_account_id: _dropParentAccountSnake,
    parentAccountId: _dropParentAccountCamel,
    mapping_id: _dropMappingId,
    mappingId: _dropMappingIdCamel,
    ...safeTrade
  } = trade;
  const out: any = {
    ...safeTrade,
    notes: sanitizeTradeNotesForStudent(trade.notes),
  };
  if ('comment' in safeTrade) {
    out.comment = sanitizeTradeNotesForStudent(safeTrade.comment);
  }
  if (typeof trade.rejection_reason === 'string' && trade.rejection_reason.trim().length > 0) {
    const cleanedReason = scrubParentTicketReferences(trade.rejection_reason)
      .replace(UUID_REGEX, '')
      .replace(EMAIL_REGEX, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    out.rejection_reason = cleanedReason || 'Execution could not be completed on child account.';
  }
  if (typeof trade.rejectionReason === 'string' && trade.rejectionReason.trim().length > 0) {
    const cleanedCamel = scrubParentTicketReferences(trade.rejectionReason)
      .replace(UUID_REGEX, '')
      .replace(EMAIL_REGEX, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    out.rejectionReason = cleanedCamel || 'Execution could not be completed on child account.';
  }
  return out;
}

export function sanitizeAssignmentForStudent<T extends Record<string, any> | null | undefined>(assignment: T): T {
  if (!assignment || typeof assignment !== 'object') {
    return assignment;
  }
  const {
    parent_account_id: _dropParentAccSnake,
    parentAccountId: _dropParentAccCamel,
    suspended_by: _dropSuspendedBySnake,
    suspendedBy: _dropSuspendedByCamel,
    ...safeAssignment
  } = assignment as Record<string, any>;
  if ('suspension_reason' in safeAssignment) {
    safeAssignment.suspension_reason = sanitizeSuspensionReasonText(safeAssignment.suspension_reason);
  }
  if ('suspensionReason' in safeAssignment) {
    safeAssignment.suspensionReason = sanitizeSuspensionReasonText(safeAssignment.suspensionReason);
  }
  return safeAssignment as T;
}

export interface StudentOwnedAccountMeta {
  id: string;
  accountNumber: string;
  brokerServer: string;
}

export interface StudentLogFilterScope {
  ownedChildIds: Set<string>;
  ownedAssignmentIds: Set<string>;
  ownedChildTickets: Set<string>;
  parentTickets: Set<string>;
  parentTicketsByChildTicket: Map<string, Set<string>>;
  ownedAccounts: StudentOwnedAccountMeta[];
}

function extractUuids(text: string): string[] {
  const matches = text.match(UUID_REGEX);
  return matches ? matches.map((m) => m.toLowerCase()) : [];
}

function containsForeignUuid(text: string, scope: StudentLogFilterScope): boolean {
  for (const id of extractUuids(text)) {
    if (!scope.ownedChildIds.has(id) && !scope.ownedAssignmentIds.has(id)) {
      return true;
    }
  }
  return false;
}

function detailsMatchOwnedAccount(details: string, scope: StudentLogFilterScope): boolean {
  const normalized = details.toLowerCase();
  if (normalized.startsWith('parent ') || normalized.includes('parent mt5') || normalized.includes('parent account')) {
    return false;
  }
  for (const acc of scope.ownedAccounts) {
    if (!acc.accountNumber) continue;
    const numNeedle = `#${acc.accountNumber}`;
    if (!details.includes(numNeedle)) continue;
    if (acc.brokerServer && details.includes('(') && !details.includes(acc.brokerServer)) {
      continue;
    }
    return true;
  }
  return false;
}

function formatStudentSafeSummary(log: SyncLog, childTicket?: string): string {
  const ev = String(log.eventType || '').toUpperCase();
  const latencySuffix =
    log.latencyMs != null && Number.isFinite(Number(log.latencyMs)) && Number(log.latencyMs) > 0
      ? ` (${Math.round(Number(log.latencyMs))}ms)`
      : '';

  if (ev === 'BROKER_ACK_EXECUTED') {
    return childTicket
      ? `Child trade #${childTicket} executed on your MT5 demo terminal${latencySuffix}.`
      : `Child trade executed on your MT5 demo terminal${latencySuffix}.`;
  }

  if (ev.startsWith('BROKER_ACK_')) {
    const statusLabel = ev.replace('BROKER_ACK_', '').toLowerCase().replace(/_/g, ' ');
    return childTicket
      ? `Child order status (${statusLabel}) recorded for ticket #${childTicket}${latencySuffix}.`
      : `Child order status (${statusLabel}) recorded for your account${latencySuffix}.`;
  }

  if (ev === 'CHILD_BALANCE_PAUSED') {
    return 'Copy trading auto-paused because your verified child balance fell below the minimum threshold. Open positions remain intact.';
  }

  if (ev === 'CHILD_BALANCE_RESUMED') {
    return 'Copy trading auto-resumed after your verified child balance met the recovery threshold.';
  }

  if (ev === 'BRIDGE_TERMINAL_CONNECTED') {
    return 'Your child MT5 Demo terminal connected via EA heartbeat.';
  }

  if (ev === 'GOLD_SYMBOL_VERIFICATION_INVALIDATED') {
    return 'Child broker Gold symbol verification was cleared pending fresh EA symbol specs.';
  }

  if (ev === 'LOT_SETTINGS_UPDATED') {
    return 'Copy-trading lot sizing settings were updated for your link.';
  }

  if (ev === 'ASSIGNMENT_STATUS_UPDATED') {
    return 'Your copy-trading link status was updated.';
  }

  if (ev === 'ASSIGNMENT_UNLINKED') {
    return 'Your copy-trading link was removed.';
  }

  if (ev === 'TERMINAL_TOKEN_ROTATED') {
    return 'Your child MT5 terminal authentication token was rotated.';
  }

  const scrubbed = scrubParentTicketReferences(log.details || '')
    .replace(UUID_REGEX, '[scoped]')
    .replace(/\$\d[\d,]*(?:\.\d+)?/g, '[redacted]')
    .replace(/\b\d+(?:\.\d+)?\s*lots?\b/gi, '[lots]');
  return scrubbed || 'Child terminal sync event recorded.';
}

export function filterAndScrubSyncLogsForStudent(
  logs: SyncLog[],
  scope: StudentLogFilterScope
): SyncLog[] {
  const result: SyncLog[] = [];

  for (const log of logs) {
    const ev = String(log.eventType || '').toUpperCase();
    const details = String(log.details || '');

    if (
      BLOCKED_STUDENT_EVENT_PREFIXES.some((prefix) => ev.startsWith(prefix)) ||
      BLOCKED_STUDENT_EXACT_EVENTS.has(ev)
    ) {
      continue;
    }

    if (containsForeignUuid(details, scope)) {
      continue;
    }

    const ticketStr = log.ticket != null ? String(log.ticket).trim() : '';

    if (ticketStr) {
      if (!scope.ownedChildTickets.has(ticketStr)) {
        continue;
      }

      if (
        ev.startsWith('BROKER_ACK_') &&
        /for parent ticket #/i.test(details) &&
        !details.includes(`-> child #${ticketStr}`)
      ) {
        continue;
      }

      // Guard against rare numeric collision where a log on the same numeric ticket
      // explicitly references a different parent ticket not mapped to this student's child ticket.
      const parentMention = details.match(/parent(?:\s+ticket)?\s*#?\s*(\d+)/i);
      if (parentMention && parentMention[1]) {
        const mappedParents = scope.parentTicketsByChildTicket.get(ticketStr);
        if (mappedParents && mappedParents.size > 0 && !mappedParents.has(parentMention[1])) {
          continue;
        }
      }

      result.push({
        id: log.id,
        timestamp: log.timestamp,
        eventType: log.eventType,
        level: log.level,
        details: formatStudentSafeSummary(log, ticketStr),
        latencyMs: log.latencyMs,
        ticket: ticketStr,
      });
      continue;
    }

    if (!CHILD_LIFECYCLE_EVENTS_NO_TICKET.has(ev)) {
      continue;
    }

    let ownsLifecycleEvent = false;
    if (ev === 'CHILD_BALANCE_PAUSED' || ev === 'CHILD_BALANCE_RESUMED') {
      ownsLifecycleEvent = extractUuids(details).some((id) => scope.ownedChildIds.has(id));
    } else if (
      ev === 'LOT_SETTINGS_UPDATED' ||
      ev === 'ASSIGNMENT_STATUS_UPDATED' ||
      ev === 'ASSIGNMENT_UNLINKED'
    ) {
      ownsLifecycleEvent = extractUuids(details).some((id) => scope.ownedAssignmentIds.has(id));
    } else if (ev === 'BRIDGE_TERMINAL_CONNECTED') {
      ownsLifecycleEvent =
        details.toUpperCase().startsWith('CHILD ') && detailsMatchOwnedAccount(details, scope);
    } else if (ev === 'TERMINAL_TOKEN_ROTATED') {
      ownsLifecycleEvent =
        details.toLowerCase().includes('for child account #') && detailsMatchOwnedAccount(details, scope);
    } else if (ev === 'GOLD_SYMBOL_VERIFICATION_INVALIDATED') {
      ownsLifecycleEvent = detailsMatchOwnedAccount(details, scope);
    }

    if (!ownsLifecycleEvent) {
      continue;
    }

    result.push({
      id: log.id,
      timestamp: log.timestamp,
      eventType: log.eventType,
      level: log.level,
      details: formatStudentSafeSummary(log),
      latencyMs: log.latencyMs,
    });
  }

  return result;
}
