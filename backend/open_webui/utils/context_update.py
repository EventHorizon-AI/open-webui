"""Hidden context_update tool deliveries.

Skills, attached knowledge, and recalled memories are delivered to the model
as hidden ``context_update`` tool calls so replayed history stays identical
across turns. Each call carries one <section> per context source: the first
delivery holds the full item list and later ones hold only the change
(<added>/<removed>).
"""

from __future__ import annotations

import hashlib
import html
import logging
import re

from open_webui.utils.misc import is_tool_result_error, output_id

log = logging.getLogger(__name__)

CONTEXT_UPDATE_TOOL = 'context_update'

UPDATE_SECTION_ORDER = ('available_skills', 'attached_knowledge', 'recalled_memories')

_UPDATE_ITEM_TAGS = {
    'available_skills': 'skill',
    'attached_knowledge': 'knowledge',
    'recalled_memories': 'memory',
}
_UPDATE_ITEM_PATTERNS = {
    'available_skills': re.compile(r'<skill>.*?</skill>', re.DOTALL),
    'attached_knowledge': re.compile(r'<knowledge\b[^>]*/>'),
    'recalled_memories': re.compile(r'<memory\b[^>]*>.*?</memory>', re.DOTALL),
}

SKILLS_INSTRUCTION = (
    'The following skills provide specialized instructions for specific tasks.\n'
    "When a task matches a skill's description, call the view_skill tool\n"
    "with the skill's id to load its full instructions."
)

# A section's standing instruction sits above its tag in every injection.
# It is stored as plain text and wrapped in an <instructions> tag at
# delivery time, so the no-skill-tools branch can keep using the raw line.
# The fold only extracts item tags inside the section, so the preamble
# never pollutes the added/removed diff — and a full re-injection after
# compaction restores it automatically.
_UPDATE_SECTION_PREAMBLES = {
    'available_skills': SKILLS_INSTRUCTION,
}


def _section_preamble(section: str) -> str | None:
    """Plain instruction text wrapped in an <instructions> tag, or None."""
    text = _UPDATE_SECTION_PREAMBLES.get(section)
    if text is None:
        return None
    return f'<instructions>\n{text}\n</instructions>'


CONTEXT_UPDATE_NOTE = (
    '## Context Updates\n\n'
    'Available skills, attached knowledge, and recalled memories are part of the system prompt.\n'
    f'The system injects a hidden `{CONTEXT_UPDATE_TOOL}` tool call automatically whenever '
    'this context is first provided or changes mid-conversation: the first injection carries the '
    'full context, and later injections describe only what changed.\n'
    'Treat injected sections as current system prompt and follow them; anything not mentioned '
    'as added, changed, or removed remains in effect.\n'
    'For recalled memories, removal only means the memory is no longer part of the recalled '
    'context — memories are never deleted through this tool.'
)


def hidden_tool_result(name: str, result: str) -> list[dict]:
    """Use ordinary saved tool output for internal context without displaying it in chat."""
    call_id = output_id('fc')
    return [
        {
            'type': 'function_call',
            'id': call_id,
            'call_id': call_id,
            'name': name,
            'hidden': True,
            'arguments': '{}',
            'status': 'completed',
        },
        {
            'type': 'function_call_output',
            'id': output_id('fco'),
            'call_id': call_id,
            'output': [{'type': 'input_text', 'text': result}],
            'status': 'completed',
        },
    ]


def context_update_output(sections: list[str], content_by_section: dict[str, str]) -> list[dict]:
    """Describe context updates in one hidden tool call."""
    parts = []
    for name in sections:
        # A section's standing instruction sits in front of its tag, on every
        # injection, so each delivery is self-contained.
        preamble = _section_preamble(name)
        if preamble:
            parts.append(preamble + '\n\n')
        parts.append(f'<{name}>\n{content_by_section[name]}\n</{name}>\n')
    return hidden_tool_result(CONTEXT_UPDATE_TOOL, ''.join(parts).rstrip('\n'))


def memory_update_items(recalled: list[dict] | None) -> dict[str, str]:
    """Keyed <memory> elements for a recall run; empty when nothing was recalled.

    A memory's path rides on the element as a ``path`` attribute; the body is
    the bare label, without the legacy ``path: content`` prefix.
    """
    if not recalled:
        return {}
    items = {}
    for item in recalled:
        label = html.escape(str(item.get('label') or ''), quote=False)
        path = item.get('path')
        path_attr = f' path="{html.escape(str(path), quote=True)}"' if path else ''
        # Recall hits normally carry their memory id; label hashes stand in for
        # the rare vector stores that do not return ids.
        key = str(item.get('id') or hashlib.sha1(label.encode()).hexdigest()[:16])
        memory_type = html.escape(str(item.get('type') or 'context'), quote=True)
        items[key] = f'<memory id="{key}" type="{memory_type}"{path_attr}>{label}</memory>'
    return items


def update_item_key(section: str, element: str) -> str | None:
    if section == 'available_skills':
        match = re.search(r'<id>(.*?)</id>', element, re.DOTALL)
        return match.group(1).strip() if match else None
    match = re.search(r'\bid="([^"]*)"', element)
    if not match:
        return None
    item_id = match.group(1)
    if section == 'attached_knowledge':
        type_match = re.search(r'\btype="([^"]*)"', element)
        return f'{type_match.group(1)}:{item_id}' if type_match else item_id
    return item_id


def _extract_update_items(section: str, text: str) -> dict[str, str]:
    """Keyed items parsed from a section's baseline or <added> block."""
    items = {}
    for match in _UPDATE_ITEM_PATTERNS[section].finditer(text):
        element = match.group(0).strip()
        key = update_item_key(section, element)
        if key:
            items[key] = element
    return items


def _update_section_text(content: str, section: str) -> str | None:
    match = re.search(rf'<{section}>(.*?)</{section}>', content, re.DOTALL)
    return match.group(1) if match else None


def _context_update_results(messages: list[dict]) -> list[str]:
    """Output texts of every completed context_update call in replayed history, in order."""
    pending = {}
    results = []
    for message in messages or []:
        for call in message.get('tool_calls') or []:
            function = call.get('function')
            if isinstance(function, dict) and call.get('id'):
                pending[call['id']] = function
        function = pending.pop(message.get('tool_call_id'), None)
        if function and function.get('name') == CONTEXT_UPDATE_TOOL:
            text = message.get('content')
            if isinstance(text, str) and text and not is_tool_result_error(text):
                results.append(text)
    return results


def fold_context_updates(messages: list[dict]) -> tuple[dict[str, dict[str, str]], set[str]]:
    """Fold every context_update output in replayed history into per-section item state.

    Returns the effective item state per section plus the sections that received
    a full baseline — deltas alone cannot stand in for one, so a section without
    a baseline (for example after compaction dropped it) gets a fresh baseline.
    Unparsable output only resets that one section to unknown.
    """
    state: dict[str, dict[str, str]] = {}
    baselines: set[str] = set()
    for content in _context_update_results(messages):
        for section in UPDATE_SECTION_ORDER:
            text = _update_section_text(content, section)
            if text is None:
                continue
            try:
                added = re.search(r'<added>(.*?)</added>', text, re.DOTALL)
                removed = re.search(r'<removed>(.*?)</removed>', text, re.DOTALL)
                if added is None and removed is None:
                    state[section] = _extract_update_items(section, text)
                    baselines.add(section)
                    continue
                items = state.setdefault(section, {})
                if added is not None:
                    items.update(_extract_update_items(section, added.group(1)))
                if removed is not None:
                    for key in _removed_update_keys(section, removed.group(1)):
                        items.pop(key, None)
            except Exception:
                log.debug('Failed to fold context_update section %s', section, exc_info=True)
    return state, baselines


def _removed_update_keys(section: str, text: str) -> list[str]:
    if section == 'available_skills':
        return [key.strip() for key in re.findall(r'<skill>\s*<id>(.*?)</id>\s*</skill>', text, re.DOTALL)]
    tag = _UPDATE_ITEM_TAGS[section]
    return re.findall(rf'<{tag}\b[^>]*\bid="([^"]*)"[^>]*/>', text)


def _removed_update_marker(section: str, key: str) -> str:
    tag = _UPDATE_ITEM_TAGS[section]
    if section == 'available_skills':
        return f'<{tag}><id>{key}</id></{tag}>'
    return f'<{tag} id="{key}"/>'


def context_update_section(
    section: str,
    items: dict[str, str],
    state: dict[str, dict[str, str]],
    baselines: set[str],
) -> tuple[str, str] | None:
    """Diff a section's current items against what the model last received.

    The first delivery carries the full baseline; later ones carry only the
    change, so unchanged content is never re-sent. Removal-only changes are
    also reported, where the old code stayed silent and left stale context.
    """
    previous = state.get(section)
    if section not in baselines or previous is None:
        if not items:
            return None
        return (section, '\n'.join(items.values()))
    added = {key: item for key, item in items.items() if previous.get(key) != item}
    removed = sorted(key for key in previous if key not in items)
    if not added and not removed:
        return None
    blocks = []
    if added:
        blocks.append('<added>\n' + '\n'.join(added.values()) + '\n</added>')
    if removed:
        markers = ''.join(_removed_update_marker(section, key) for key in removed)
        blocks.append(f'<removed>\n{markers}\n</removed>')
    return (section, '\n'.join(blocks))


def leading_context_update_pair(output: list[dict]) -> list[dict]:
    """The turn's leading hidden context_update call pair, or [] when absent.

    The first injection of a turn carries the sections the model was given up
    front; replaying this existing pair keeps that delivery byte-identical to
    what the turn already established.
    """
    for index, item in enumerate(output or []):
        if item.get('type') != 'function_call' or item.get('name') != CONTEXT_UPDATE_TOOL:
            continue
        call_id = item.get('call_id') or item.get('id')
        partner = output[index + 1] if index + 1 < len(output) else None
        if partner and partner.get('type') == 'function_call_output' and partner.get('call_id') == call_id:
            return [item, partner]
        return []
    return []
