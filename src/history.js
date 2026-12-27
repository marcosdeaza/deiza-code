/**
 * DEIZA CODE — Conversation history: compaction before the window fills up, and repair of
 * interrupted tool calls so the engine always receives a well-formed conversation.
 */
const { getActiveContextTokens } = require('./session');

const COMPACT_THRESHOLD_TOKENS = 700000;

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '').trim() || '{}'); } catch { return null; }
}

/**
 * Smart conversation context compaction (automatic, before the window fills up).
 * Compresses historical turns, tool outputs, and discussions into a dense, structured
 * architectural summary, drastically reducing active tokens while preserving full memory.
 */
function compactContext(messages, { force = false, threshold = COMPACT_THRESHOLD_TOKENS } = {}) {
  if (!Array.isArray(messages) || messages.length < 4) {
    return { compacted: false, reason: 'history_too_short' };
  }

  const beforeTokens = getActiveContextTokens(messages);
  if (!force && beforeTokens < threshold) {
    return { compacted: false, reason: 'under_threshold', beforeTokens };
  }

  const sysMsg = messages[0]?.role === 'system' ? messages[0] : null;
  const startIndex = sysMsg ? 1 : 0;
  
  // Keep the most recent user/assistant exchange intact (last 4 non-system turns)
  const nonSystemCount = messages.length - startIndex;
  if (nonSystemCount <= 3) {
    return { compacted: false, reason: 'history_too_short' };
  }
  const keepCount = Math.min(4, Math.max(2, Math.floor(nonSystemCount / 3)));
  const splitIndex = messages.length - keepCount;
  if (splitIndex <= startIndex) {
    return { compacted: false, reason: 'history_too_short' };
  }

  const turnsToCompact = messages.slice(startIndex, splitIndex);
  const recentTurns = messages.slice(splitIndex);

  // Extract root goal, constraints, user requests, files, commands, decisions
  let originalGoal = '';
  const criticalConstraints = new Set();
  const userRequests = [];
  const modifiedFiles = new Set();
  const readFiles = new Set();
  const executedCommands = [];
  const keyConclusions = [];

  for (const m of turnsToCompact) {
    if (!m) continue;
    if (m.role === 'user') {
      const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(p => p.text || '').join(' ') : '';
      if (!text) continue;

      // Check if this is a previous compaction anchor — DO NOT DISCARD, MERGE IT!
      if (text.startsWith('[MEMORIA DE SESIÓN COMPACTADA') || text.startsWith('[CONTEXTO PREVIO COMPACTADO')) {
        const lines = text.split('\n');
        let currentSection = '';
        for (const rawLine of lines) {
          const l = rawLine.trim();
          if (l.startsWith('• Objetivo original y visión del proyecto:')) { currentSection = 'goal'; continue; }
          if (l.startsWith('• Restricciones y reglas críticas')) { currentSection = 'constraints'; continue; }
          if (l.startsWith('• Objetivos abordados') || l.startsWith('• Historial de peticiones')) { currentSection = 'requests'; continue; }
          if (l.startsWith('• Archivos creados o modificados')) { currentSection = 'modified'; continue; }
          if (l.startsWith('• Archivos leídos o consultados')) { currentSection = 'read'; continue; }
          if (l.startsWith('• Comandos de terminal')) { currentSection = 'commands'; continue; }
          if (l.startsWith('• Conclusiones técnicas')) { currentSection = 'decisions'; continue; }
          if (l.startsWith('• Estado:')) { currentSection = ''; continue; }

          if (currentSection === 'goal' && l) {
            if (!originalGoal) originalGoal = l;
            else originalGoal += '\n' + l;
          } else if (currentSection === 'constraints' && l.startsWith('- ')) {
            criticalConstraints.add(l.slice(2));
          } else if (currentSection === 'requests' && l.startsWith('- ')) {
            const req = l.slice(2);
            if (!userRequests.includes(req)) userRequests.push(req);
          } else if (currentSection === 'modified' && l.startsWith('- ')) {
            modifiedFiles.add(l.slice(2));
          } else if (currentSection === 'read' && l.startsWith('- ')) {
            readFiles.add(l.slice(2));
          } else if (currentSection === 'commands' && l.startsWith('- ')) {
            if (!executedCommands.includes(l.slice(2))) executedCommands.push(l.slice(2));
          } else if (currentSection === 'decisions' && l.startsWith('- ')) {
            if (!keyConclusions.includes(l.slice(2))) keyConclusions.push(l.slice(2));
          }
        }
        continue;
      }

      // Regular user message
      if (!originalGoal) {
        // First user message is the session's root goal! Preserve with its full rules/constraints
        originalGoal = text.trim().slice(0, 1500);
      }

      // Extract explicit constraints, rules and negative constraints
      const rawLines = text.split('\n');
      for (const line of rawLines) {
        const trimmed = line.trim();
        if (/restricci|prohibid|no usar|sin usar|mant[eé]n|esquema|schema|currency|moneda|fee|cancellation|puerto|port|endpoint|tabla|database|modelo|config|obligatori|important|jam[aá]s|siempre/i.test(trimmed)) {
          criticalConstraints.add(trimmed.slice(0, 200));
        }
      }

      const firstLine = text.trim().split('\n')[0].slice(0, 140);
      if (firstLine && !userRequests.includes(firstLine)) {
        userRequests.push(firstLine);
      }
    } else if (m.role === 'assistant') {
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          const fn = tc?.function || {};
          const name = fn.name;
          const args = parseArgs(fn.arguments) || {};
          if (name === 'write_file' || name === 'append_file' || name === 'edit_file') {
            if (args.path) modifiedFiles.add(args.path);
          } else if (name === 'read_file' || name === 'view_image') {
            if (args.path) readFiles.add(args.path);
          } else if (name === 'run_command' && args.command) {
            executedCommands.push(args.command.slice(0, 90));
          }
        }
      }
      if (typeof m.content === 'string' && m.content.trim()) {
        const lines = m.content.trim().split('\n').filter(l => l.trim());
        for (const l of lines) {
          if (/decisi[oó]n|arquitectura|backend|frontend|base de datos|schema|tabla|modelo|regla/i.test(l)) {
            const clean = l.replace(/^[-*•#\s]+/, '').slice(0, 180);
            if (!keyConclusions.includes(clean)) keyConclusions.push(clean);
          }
        }
        const summarySnippet = lines[lines.length - 1].slice(0, 160);
        if (summarySnippet && !summarySnippet.startsWith('✓') && !keyConclusions.includes(summarySnippet)) {
          keyConclusions.push(summarySnippet);
        }
      }
    }
  }

  let summary = `[MEMORIA DE SESIÓN COMPACTADA · AUTO-COMPACT]\n`;
  if (originalGoal) {
    summary += `• Objetivo original y visión del proyecto:\n${originalGoal.split('\n').map(l => '  ' + l).join('\n')}\n`;
  }
  if (criticalConstraints.size > 0) {
    summary += `• Restricciones y reglas críticas activas:\n  - ${Array.from(criticalConstraints).join('\n  - ')}\n`;
  }
  if (userRequests.length > 0) {
    summary += `• Historial de peticiones y correcciones:\n  - ${userRequests.slice(-16).join('\n  - ')}\n`;
  }
  if (modifiedFiles.size > 0) {
    summary += `• Archivos creados o modificados en la sesión:\n  - ${Array.from(modifiedFiles).join('\n  - ')}\n`;
  }
  if (readFiles.size > 0) {
    summary += `• Archivos leídos o consultados:\n  - ${Array.from(readFiles).slice(-15).join('\n  - ')}\n`;
  }
  if (executedCommands.length > 0) {
    summary += `• Comandos de terminal ejecutados:\n  - ${executedCommands.slice(-10).join('\n  - ')}\n`;
  }
  if (keyConclusions.length > 0) {
    summary += `• Conclusiones técnicas y decisiones previas:\n  - ${keyConclusions.slice(-8).join('\n  - ')}\n`;
  }
  summary += `• Estado: Sesión compactada exitosamente. Continúa trabajando desde los mensajes recientes sin perder coherencia.`;

  const compactAnchor = [
    {
      role: 'user',
      content: summary,
    },
    {
      role: 'assistant',
      content: 'Memoria de la conversación compactada y consolidada. Tengo presente todo el historial del proyecto, el objetivo original, restricciones obligatorias, archivos modificados y decisiones previas. Continuamos con el objetivo actual.',
    },
  ];

  messages.length = 0;
  if (sysMsg) messages.push(sysMsg);
  messages.push(...compactAnchor);
  messages.push(...recentTurns);

  // Clean any dangling tool messages right after compact anchor
  const anchorEnd = (sysMsg ? 1 : 0) + compactAnchor.length;
  while (messages.length > anchorEnd && messages[anchorEnd].role === 'tool') {
    messages.splice(anchorEnd, 1);
  }

  sanitizeHistory(messages);

  const afterTokens = getActiveContextTokens(messages);
  const freedPct = Math.max(0, Math.round(((beforeTokens - afterTokens) / (beforeTokens || 1)) * 100));

  return {
    compacted: true,
    beforeTokens,
    afterTokens,
    freedPct,
  };
}

/** Where the model's own control marks start inside an answer (outside code), or -1. They are never meant to be read. */
const LEAK = /<\/?(?:think|tool[_ ]calls?|invoke|budget:[\w:]+)\b[^>\n]*>|<\/?parameter(?:\s+name=[^>\n]*)?>|<[|｜][^>\n]{1,40}[|｜]>/g;
function leakAt(text) {
  const s = String(text || '');
  if (!s.includes('<')) return -1;
  for (const m of s.matchAll(LEAK)) {
    const before = s.slice(0, m.index);
    const fenced = (before.match(/```/g) || []).length % 2 === 1;
    const inline = (before.slice(before.lastIndexOf('\n') + 1).match(/`/g) || []).length % 2 === 1;
    if (!fenced && !inline) return m.index;
  }
  return -1;
}

/**
 * Ensures message history conforms to provider constraints.
 * Closes unclosed tool calls with matching responses, merges accidental duplicate consecutive turns,
 * and guarantees conversation begins with user. It never writes in the assistant's name: a made-up line after
 * the tool results is the last thing the model reads, and it answers with broken calls and leaked markup.
 */
function sanitizeHistory(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;

  // 0. Lines 3.0.0 and 3.0.1 added after every tool result, and answers spoiled by them
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'assistant' || typeof m.content !== 'string' || !m.content) continue;
    if (!m.tool_calls && /^Acciones (finalizadas|previas completadas) o interrumpidas\.$/.test(m.content.trim())) { messages.splice(i, 1); continue; }
    const cut = leakAt(m.content);
    if (cut >= 0) { m.content = m.content.slice(0, cut).trim() || (m.tool_calls ? null : '…'); }
  }

  // 1. Repair any dangling tool_calls without matching tool responses
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      let j = i + 1;
      const toolMessages = [];
      while (j < messages.length && messages[j].role === 'tool') {
        toolMessages.push(messages[j]);
        j++;
      }
      const answered = new Set(toolMessages.map(x => x.tool_call_id));
      for (const tc of m.tool_calls) {
        if (!answered.has(tc.id)) {
          messages.splice(j, 0, { role: 'tool', tool_call_id: tc.id, content: 'Interrumpido antes de ejecutarse.' });
          j++;
        }
      }
    }
  }

  // 2. Merge consecutive identical roles (except tool messages under assistant)
  const mergeContent = (c1, c2) => {
    if (typeof c1 === 'string' && typeof c2 === 'string') {
      return (c1 ? c1 + '\n\n' : '') + c2;
    }
    const toParts = (c) => {
      if (typeof c === 'string') return [{ type: 'text', text: c }];
      if (Array.isArray(c)) return [...c];
      return [{ type: 'text', text: String(c || '') }];
    };
    return [...toParts(c1), ...toParts(c2)];
  };

  let i = 0;
  while (i < messages.length - 1) {
    const cur = messages[i];
    const next = messages[i + 1];
    if (cur.role === next.role && cur.role !== 'tool' && cur.role !== 'system') {
      if (cur.role === 'assistant' && (Array.isArray(cur.tool_calls) && cur.tool_calls.length > 0)) {
        i++;
        continue;
      }
      cur.content = mergeContent(cur.content, next.content);
      messages.splice(i + 1, 1);
    } else {
      i++;
    }
  }

  // 3. Ensure conversation after system prompt starts with user
  let startIdx = (messages.length > 0 && messages[0].role === 'system') ? 1 : 0;
  while (messages.length > startIdx && (messages[startIdx].role === 'assistant' || messages[startIdx].role === 'tool')) {
    messages.splice(startIdx, 1);
  }

  return messages;
}

module.exports = { compactContext, sanitizeHistory, parseArgs, leakAt };
