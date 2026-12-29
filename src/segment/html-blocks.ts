/**
 * Stage 3: HTML block segmentation.
 *
 * The DOM is walked with node-html-parser, which exposes a source `range` on every node. That is
 * the reason it is used here rather than a faster tag stripper: a block that cannot point back at
 * the exact source offsets it came from cannot be traced, and traceability is a requirement.
 *
 * Segmentation emits one block per run of inline content between block level elements. A container
 * such as a Gmail quote wrapper does not become a block itself; instead every block inside it
 * records its ancestry. That is deliberate, because interleaved replies put new content inside and
 * between quote containers, and a container-level decision cannot express that.
 *
 * Blocks tile the source: each block's range is extended backwards to the end of the previous
 * block, and the last block runs to the end of the document, so concatenating block texts
 * reproduces the HTML exactly.
 */

import { type HTMLElement, type Node, NodeType, parse } from 'node-html-parser';
import { loadPatterns, type SelectorPattern } from '../detect/patterns';
import { detectAttributionLine, detectInlineAnnouncement, detectQuotedHeaderBlock, detectRuleSeparator } from '../detect/reply-header';
import { detectForwardMarker } from '../detect/forward-header';
import { detectSignatureDelimiter, detectSignaturePhrases, detectSignatureShape } from '../detect/signature';
import { detectDisclaimer } from '../detect/disclaimer';
import { decodeEntities, stripTagsToText } from '../canonical/html';
import { computeFeatures } from './features';
import { type Block, type BlockKind, type Evidence } from './types';

/** Elements that break a run of inline content. */
const BLOCK_TAGS = new Set([
    'address',
    'article',
    'aside',
    'blockquote',
    'body',
    'center',
    'dd',
    'div',
    'dl',
    'dt',
    'fieldset',
    'figcaption',
    'figure',
    'footer',
    'form',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'header',
    'hr',
    'html',
    'li',
    'main',
    'nav',
    'ol',
    'p',
    'pre',
    'section',
    'table',
    'tbody',
    'td',
    'tfoot',
    'th',
    'thead',
    'tr',
    'ul'
]);

/** Elements whose content is never visible text. */
const INVISIBLE_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript', 'template', 'meta', 'link']);

interface ParsedSelector {
    tag: string | null;
    className: string | null;
    id: string | null;
    attr: { name: string; value: string } | null;
}

/**
 * Parse the simple selector forms used in html-clients.json.
 *
 * Only `tag`, `tag.class`, `tag#id`, `tag[attr=value]` and their bare forms are supported. A full
 * CSS engine is not needed, and a hand written matcher makes the behaviour predictable, including
 * the Outlook Web nesting rule below.
 */
function parseSelector(selector: string): ParsedSelector {
    const attrMatch = selector.match(/^([a-z0-9-]*)\[([a-z-]+)=["']?([^\]"']+)["']?\]$/i);
    if (attrMatch) {
        return { tag: attrMatch[1] || null, className: null, id: null, attr: { name: attrMatch[2] as string, value: (attrMatch[3] as string).toLowerCase() } };
    }
    const idMatch = selector.match(/^([a-z0-9-]*)#([\w-]+)$/i);
    if (idMatch) {
        return { tag: idMatch[1] || null, className: null, id: (idMatch[2] as string).toLowerCase(), attr: null };
    }
    const classMatch = selector.match(/^([a-z0-9-]*)\.([\w-]+)$/i);
    if (classMatch) {
        return { tag: classMatch[1] || null, className: (classMatch[2] as string).toLowerCase(), id: null, attr: null };
    }
    return { tag: selector.toLowerCase() || null, className: null, id: null, attr: null };
}

const SELECTOR_CACHE = new Map<string, ParsedSelector>();

function selectorFor(selector: string): ParsedSelector {
    let parsed = SELECTOR_CACHE.get(selector);
    if (!parsed) {
        parsed = parseSelector(selector);
        SELECTOR_CACHE.set(selector, parsed);
    }
    return parsed;
}

/**
 * Class name comparison that tolerates the Outlook Web nesting prefix.
 *
 * When Outlook Web quotes a message it rewrites the quoted markup's class names with an `x_`
 * prefix, so a quoted Gmail reply arrives as `x_gmail_quote`. Stripping the prefix keeps the
 * detectors working one level deeper into the history, which is exactly where they are needed.
 */
function classMatches(classNames: readonly string[], wanted: string): boolean {
    for (const name of classNames) {
        const lowered = name.toLowerCase();
        if (lowered === wanted || lowered.replace(/^x_/, '') === wanted) {
            return true;
        }
    }
    return false;
}

function elementMatches(element: HTMLElement, selector: ParsedSelector): boolean {
    if (selector.tag && element.rawTagName?.toLowerCase() !== selector.tag) {
        return false;
    }
    if (selector.className) {
        const classes = String(element.getAttribute('class') || '')
            .split(/\s+/)
            .filter(Boolean);
        if (!classMatches(classes, selector.className)) {
            return false;
        }
    }
    if (selector.id) {
        const id = String(element.getAttribute('id') || '').toLowerCase();
        if (id !== selector.id && id.replace(/^x_/, '') !== selector.id) {
            return false;
        }
    }
    if (selector.attr) {
        const value = String(element.getAttribute(selector.attr.name) || '').toLowerCase();
        if (value !== selector.attr.value) {
            return false;
        }
    }
    return true;
}

/** Outlook and Word mark a reply boundary with a top border on an otherwise empty element. */
function hasTopBorder(element: HTMLElement): boolean {
    const style = String(element.getAttribute('style') || '');
    return /border-top\s*:\s*(?!none)[^;]+/i.test(style);
}

interface Ancestor {
    element: HTMLElement;
    matches: SelectorPattern[];
}

interface InlineRun {
    nodes: Node[];
    ancestors: Ancestor[];
}

function isElement(node: Node): node is HTMLElement {
    return node.nodeType === NodeType.ELEMENT_NODE;
}

/**
 * Markup that leaked into a text node.
 *
 * node-html-parser treats `<pre>` as a raw text element, so its children are never parsed and its
 * markup arrives as literal text. Per the HTML specification `<pre>` content is ordinary parsed
 * markup, and a browser renders a `<table>` inside a `<pre>` as a table, so the reader never saw
 * those angle brackets. Leaving them in would put raw HTML into the extracted text, which is
 * exactly what happened to Gmail signature tables wrapped in `<pre>`.
 *
 * Someone genuinely quoting HTML source escapes it as `&lt;table&gt;`, which is a text node with no
 * tags in it and is therefore untouched by this.
 *
 * Both patterns stop at the next `<` as well as at their own closer, so an opener with no closer
 * is charged only for the text up to the next opener. With `[^\]]*` and `[^>]*` each of 80,000
 * unclosed openers in one <pre> text node rescanned the rest of the node: 6.7 seconds per pattern
 * on 240 KB.
 */
const CONDITIONAL_COMMENT = /<!\[[^\]<>]*\]>/g;
// A doctype the parser left in a text node, which Outlook 2003 era mail repeats inside the body.
// Someone quoting one in prose writes it escaped, as a text node without the literal bracket.
const DOCTYPE = /<!doctype[^>]{0,200}>/gi;
const LEAKED_MARKUP = /<[a-z][a-z0-9]*(?:\s[^<>]*)?>/i;

/** Leading lines of a block, for line anchored detectors. */
function firstLines(text: string, limit = 3): string[] {
    return text
        .split('\n', limit)
        .map(line => line.trim())
        .filter(Boolean);
}

/** Text projection of an inline run, with <br> and block boundaries becoming newlines. */
function projectText(nodes: readonly Node[]): string {
    let out = '';
    const visit = (node: Node) => {
        if (node.nodeType === NodeType.TEXT_NODE) {
            const raw = node.rawText ?? '';
            const cleaned = raw.replace(CONDITIONAL_COMMENT, '').replace(DOCTYPE, '');
            out += LEAKED_MARKUP.test(cleaned) ? stripTagsToText(cleaned) : decodeEntities(cleaned);
            return;
        }
        if (!isElement(node)) {
            return;
        }
        const tag = node.rawTagName?.toLowerCase() ?? '';
        if (INVISIBLE_TAGS.has(tag)) {
            return;
        }
        if (tag === 'br') {
            out += '\n';
            return;
        }
        if (tag === 'img') {
            return;
        }
        for (const child of node.childNodes) {
            visit(child);
        }
    };
    for (const node of nodes) {
        visit(node);
    }
    // Collapse runs of spaces the way a renderer would, but keep explicit newlines.
    return out
        .replace(/\r\n?/g, '\n')
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/** Descendant nodes inspected per block. Bounds per block work on pathological subtrees. */
const MAX_SCAN_NODES = 2000;

function countTag(nodes: readonly Node[], tag: string): number {
    let count = 0;
    let budget = MAX_SCAN_NODES;
    const visit = (node: Node) => {
        if (budget-- <= 0) {
            return;
        }
        if (isElement(node)) {
            if (node.rawTagName?.toLowerCase() === tag) {
                count++;
            }
            for (const child of node.childNodes) {
                visit(child);
            }
        }
    };
    for (const node of nodes) {
        visit(node);
    }
    return count;
}

function collectTagsAndClasses(nodes: readonly Node[], ancestors: readonly Ancestor[]): { tags: string[]; classes: string[] } {
    const tags = new Set<string>();
    const classes = new Set<string>();
    let budget = MAX_SCAN_NODES;
    const addElement = (element: HTMLElement) => {
        const tag = element.rawTagName?.toLowerCase();
        if (tag) {
            tags.add(tag);
        }
        for (const name of String(element.getAttribute('class') || '').split(/\s+/)) {
            if (name) {
                classes.add(name.toLowerCase());
            }
        }
    };
    for (const ancestor of ancestors) {
        addElement(ancestor.element);
    }
    const visit = (node: Node) => {
        if (budget-- <= 0) {
            return;
        }
        if (isElement(node)) {
            addElement(node);
            for (const child of node.childNodes) {
                visit(child);
            }
        }
    };
    for (const node of nodes) {
        visit(node);
    }
    return { tags: [...tags], classes: [...classes] };
}

function evidenceFromAncestry(ancestors: readonly Ancestor[]): Evidence[] {
    const evidence = new Map<string, Evidence>();
    for (const ancestor of ancestors) {
        for (const pattern of ancestor.matches) {
            const kind: Evidence['kind'] =
                pattern.role === 'quote'
                    ? 'quote-container'
                    : pattern.role === 'attribution'
                      ? 'attribution'
                      : pattern.role === 'separator'
                        ? 'separator'
                        : pattern.role === 'signature'
                          ? 'signature'
                          : pattern.role === 'disclaimer'
                            ? 'disclaimer'
                            : pattern.role === 'new'
                              ? 'new-content'
                              : 'hint';
            const id = `html:${pattern.id}`;
            const existing = evidence.get(id);
            if (!existing || existing.strength < pattern.strength) {
                evidence.set(id, { id, kind, strength: pattern.strength });
            }
        }
    }
    return [...evidence.values()];
}

function kindFor(nodes: readonly Node[], ancestors: readonly Ancestor[], text: string, evidence: readonly Evidence[]): BlockKind {
    if (!text.trim()) {
        const onlyImages = nodes.some(node => isElement(node) && node.rawTagName?.toLowerCase() === 'img');
        if (onlyImages) {
            return 'image';
        }
        const onlyRule = nodes.some(node => isElement(node) && node.rawTagName?.toLowerCase() === 'hr');
        return onlyRule ? 'separator' : 'blank';
    }
    // Checked before the embedded header block below, and the order matters: a forwarded message
    // begins with its marker and then repeats the original From/Date/Subject/To fields, so a header
    // block test would claim it first and turn every forward into reply history.
    // A forward marker is the same thing in HTML as in plain text, and must open a forwarded region
    // the same way. Without this, an HTML forward is invisible to the classifier and its contents
    // fall through to the reply history rules, which is how forwarded mail was being hidden.
    //
    // Matched per line, not against the whole block. In HTML the marker and the forwarded message's
    // headers usually collapse into one block, so a whole-block test against line anchored patterns
    // never fires.
    if (firstLines(text).some(line => detectForwardMarker(line))) {
        return 'forward_header';
    }

    // An embedded copy of the previous message's headers. Outlook and several webmail clients emit
    // From/Sent/To/Subject as one block, with <br> between the fields. This was wired into the plain
    // text segmenter only, so in HTML the strongest reply anchor there is went undetected and every
    // block after it stayed NEW_CONTENT. It was the single largest error cell against the reference.
    if (detectQuotedHeaderBlock(text.split('\n').map(line => line.trim())) !== null) {
        return 'quoted_header_block';
    }

    // A container the client marked as an attribution line, such as Gmail's gmail_attr, is the same
    // thing as a plain text "On ... wrote:" line and must anchor the region the same way.
    if (evidence.some(item => item.kind === 'attribution')) {
        return 'reply_header';
    }
    // Clients that use no marker class still emit the attribution as its own short element.
    if (!text.includes('\n') && detectAttributionLine(text)) {
        return 'reply_header';
    }
    if (ancestors.some(ancestor => ancestor.element.rawTagName?.toLowerCase() === 'blockquote')) {
        return 'quote';
    }
    const tags = new Set(ancestors.map(ancestor => ancestor.element.rawTagName?.toLowerCase()));
    if (tags.has('li')) {
        return 'list';
    }
    if (tags.has('td') || tags.has('th')) {
        return 'table';
    }
    return 'paragraph';
}

export interface HtmlSegmentation {
    /** The source HTML, unchanged. All block offsets refer to this string. */
    source: string;
    blocks: Block[];
    /** True when parsing failed and a degraded single block was produced. */
    degraded: boolean;
}

/**
 * Segment an HTML part into blocks.
 *
 * @param html decoded HTML source of the part
 * @param mimePart part id for traceability
 */
/**
 * Elements still open at the end of the document tolerated before the DOM parse is skipped.
 *
 * node-html-parser degrades cubically in the number of elements left open when the input ends: it
 * removes each of them and re-appends its children to the grandparent, and every append rescans
 * the growing child list. 5,000 unclosed divs, only 25 KB, take six and a half seconds inside the
 * parser, and 5,000 unclosed `<b>` tags 26 seconds. Size is not the signal, what is left open is.
 * Real mail, including thoroughly broken real mail, does not come close to this threshold.
 *
 * The count follows the parser's own closing rules rather than netting start tags against end
 * tags, because the parser ignores an end tag that does not name the open element: a plain count
 * is defeated by padding with end tags that close nothing. `<a><b><c>y</a></b>` nets one tag per
 * copy and leaves three open, and 500 copies already cost 150 ms, with the cube still to come.
 */
const MAX_UNCLOSED_TAGS = 500;

/**
 * Runs of character data between tags tolerated before the DOM parse is skipped.
 *
 * node-html-parser appends every text node through a path that first calls `remove()` on it, and
 * `remove()` scans the prospective parent's child list for the node. The node is not in that list
 * yet, so the scan always runs to the end: appending the k-th text child of one element costs O(k),
 * and a document that is one element holding many text children is quadratic. Measured on
 * `<div>` wrapping `a<br>` repeated: 5,000 runs 52ms, 10,000 runs 247ms, 20,000 runs 1,362ms, on
 * only 120 KB of markup. Elements are unaffected, because the parser constructs them with a null
 * parent.
 *
 * Text runs are counted before parsing as an upper bound on how many of them can end up siblings.
 * The threshold is set from the corpus rather than guessed: over a deterministic 19,982 message
 * sample holding 16,867 HTML parts, the highest count seen was 8,337 and the slowest real parse was
 * 21.5 milliseconds. 15,000 leaves most of a doubling of headroom above the worst real message and
 * still caps the adversarial case well under a second.
 */
const MAX_TEXT_RUNS = 15000;

/** Both spellings of each name: the parser's close tables match the raw tag name. */
function withUpperCase(names: readonly string[]): Set<string> {
    return new Set(names.flatMap(name => [name, name.toUpperCase()]));
}

function closeTable(table: Readonly<Record<string, readonly string[]>>): Map<string, Set<string>> {
    const map = new Map<string, Set<string>>();
    for (const [parent, children] of Object.entries(table)) {
        const set = withUpperCase(children);
        map.set(parent, set);
        map.set(parent.toUpperCase(), set);
    }
    return map;
}

/** Every way to write each name in ASCII letters of either case. */
function withAnyCase(names: readonly string[]): Set<string> {
    return new Set(names.flatMap(name => [...name].reduce<string[]>((spellings, c) => spellings.flatMap(start => [start + c, start + c.toUpperCase()]), [''])));
}

/**
 * node-html-parser's own void list, matched in any case since 9.0.25. The spellings are listed, as
 * the parser does, because lowercasing the name would also fold the Kelvin sign, which the parser
 * accepts in a tag name, into the k of <link>.
 */
const VOID_TAGS = withAnyCase(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** Elements whose content the parser reads as text up to their end tag, in any case. */
const RAW_TEXT_TAGS = new Set(['script', 'noscript', 'style', 'pre', 'textarea', 'title', 'iframe', 'xmp', 'noembed', 'noframes']);

/** The headings, each of which closes an open heading of any level. */
const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

/**
 * The parser's implicit close rules, keyed by the open element (node-html-parser 9.0.21). A start
 * tag named in the first table closes it, an end tag named in the second closes it on the way to
 * its own element, and an open <p> is also closed by the end tag of the element directly
 * containing it, unless that element is one of the exceptions. The tables match the raw tag
 * names in lower or upper case only, as the parser's do.
 */
const CLOSED_BY_OPENING = closeTable({
    li: ['li'],
    p: [
        'address',
        'article',
        'aside',
        'blockquote',
        'details',
        'dialog',
        'div',
        'dl',
        'fieldset',
        'figcaption',
        'figure',
        'footer',
        'form',
        ...HEADINGS,
        'header',
        'hgroup',
        'hr',
        'main',
        'menu',
        'nav',
        'ol',
        'p',
        'pre',
        'search',
        'section',
        'ul',
        'li',
        'dt',
        'dd',
        'center',
        'dir',
        'listing',
        'plaintext',
        'summary',
        'xmp'
    ],
    b: ['div'],
    td: ['td', 'th', 'tr', 'tbody', 'tfoot'],
    th: ['td', 'th', 'tr', 'tbody', 'tfoot'],
    tr: ['tr', 'tbody', 'tfoot'],
    thead: ['tbody', 'tfoot'],
    tbody: ['tbody', 'tfoot'],
    h1: HEADINGS,
    h2: HEADINGS,
    h3: HEADINGS,
    h4: HEADINGS,
    h5: HEADINGS,
    h6: HEADINGS,
    dt: ['dt', 'dd'],
    dd: ['dt', 'dd'],
    option: ['option', 'optgroup'],
    optgroup: ['optgroup'],
    rt: ['rt', 'rp'],
    rp: ['rt', 'rp']
});
const CLOSED_BY_CLOSING = closeTable({
    li: ['ul', 'ol'],
    a: ['div'],
    b: ['div'],
    i: ['div'],
    p: ['div'],
    td: ['tr', 'table', 'thead', 'tbody', 'tfoot'],
    th: ['tr', 'table', 'thead', 'tbody', 'tfoot'],
    tr: ['table', 'thead', 'tbody', 'tfoot'],
    tbody: ['table'],
    tfoot: ['table'],
    dt: ['dl', 'body', 'html'],
    dd: ['dl', 'body', 'html'],
    option: ['select', 'optgroup', 'datalist'],
    optgroup: ['select'],
    rt: ['ruby'],
    rp: ['ruby']
});
const P_NOT_CLOSED_BY = new Set(['a', 'audio', 'del', 'ins', 'map', 'noscript', 'video']);

/**
 * A tag name as the parser's markup pattern reads it: an ASCII letter, then the characters of its
 * name class. The parser leaves anything after the name that is not whitespace, `/>` or `>`
 * unmatched, so such a `<` is text.
 */
const TAG_NAME =
    /[a-zA-Z][-.:0-9_a-zA-Z@\xB7\xC0-\xD6\xD8-\xF6ø-ΡΣ-ϙϛ-ϯϷ-ϿЀ-ӿԀ-ԯᴀ-ᴫᵫ-ᵷᵹ-ᶚḀ-ẛἀ-ἕἘ-Ἕἠ-ὅὈ-Ὅὐ-ὗὙὛὝὟ-ώᾀ-ᾴᾶ-ᾼιῂ-ῄῆ-ῌῐ-ΐῖ-Ίῠ-Ῥῲ-ῴῶ-ῼΩK-ÅℲⅎⅠ-ↈⱠ-ⱿꜢ-ꞇꞋ-ꞎꞐ-ꞭꞰ-ꞷꟷ-ꟿꬰ-ꭚꭜ-ꭟꭤ-ꭥﬀ-ﬆﬓ-ﬗＡ-Ｚａ-ｚ\x37F-῿‌-‍‿-⁀⁰-↏Ⰰ-⿯、-퟿豈-﷏ﷰ-�]*/uy;

/** The parser's attribute pattern, read to tell a slash that ends an unquoted value from one that closes the tag. */
const ATTRIBUTE = /(=[^\t\n\f\r />=]*|[^\t\n\f\r />=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*((?:'[^']*')|(?:"[^"]*")|[^\t\n\f\r ]*))?/g;

/** Whether the attributes of a tag end in an unquoted value, so the slash before its `>` belongs to that value. */
function endsWithUnquotedValue(attributes: string): boolean {
    let last: RegExpExecArray | null = null;
    ATTRIBUTE.lastIndex = 0;
    for (let match = ATTRIBUTE.exec(attributes); match; match = ATTRIBUTE.exec(attributes)) {
        last = match;
    }
    if (!last || last.index + last[0].length !== attributes.length) {
        return false;
    }
    const value = last[2];
    return value !== undefined && value[0] !== "'" && value[0] !== '"';
}

function isAsciiLetter(code: number): boolean {
    return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

/** Whether an end tag names an open element: the same name, ASCII letters compared in either case. */
function matchesTagName(open: string, name: string): boolean {
    if (open === name) {
        return true;
    }
    if (open.length !== name.length) {
        return false;
    }
    for (let i = 0; i < name.length; i++) {
        const a = open.charCodeAt(i);
        const b = name.charCodeAt(i);
        const lower = a | 32;
        if (a !== b && (lower !== (b | 32) || lower < 97 || lower > 122)) {
            return false;
        }
    }
    return true;
}

/** Apply an end tag to the open elements the way the parser does. */
function closeElement(stack: string[], name: string): void {
    while (stack.length) {
        const top = stack[stack.length - 1] as string;
        if (matchesTagName(top, name)) {
            stack.pop();
            return;
        }
        if (CLOSED_BY_CLOSING.get(top.toUpperCase())?.has(name)) {
            stack.pop();
            continue;
        }
        const below = stack[stack.length - 2];
        if (top.toLowerCase() === 'p' && below !== undefined && below.toLowerCase() === name.toLowerCase() && !P_NOT_CLOSED_BY.has(name.toLowerCase())) {
            stack.pop();
            continue;
        }
        // Anything else is ignored, and what is open stays open.
        return;
    }
}

/**
 * Where the end tag of a raw text element starts: `</` and its name in any case, followed by `/`,
 * `>` or whitespace, as the parser looks for it. -1 when there is none.
 */
function findRawTextEnd(html: string, name: string, from: number, find: (needle: string, from: number) => number): number {
    const lower = name.toLowerCase();
    for (let at = find('</', from); at !== -1; at = html.indexOf('</', at + 2)) {
        let k = 0;
        while (k < lower.length) {
            let code = html.charCodeAt(at + 2 + k);
            if (code >= 65 && code <= 90) {
                code += 32;
            }
            if (code !== lower.charCodeAt(k)) {
                break;
            }
            k++;
        }
        const delimiter = html.charAt(at + 2 + lower.length);
        if (k === lower.length && (delimiter === '/' || delimiter === '>' || /^\s$/.test(delimiter))) {
            return at;
        }
    }
    return -1;
}

/**
 * The elements node-html-parser would leave open at the end of the document, and the number of
 * text runs it would create, from one linear pass over the source.
 *
 * Tags are delimited the way the parser's markup pattern delimits them: a name starts with an
 * ASCII letter right after `<` or `</` and runs over the characters of the parser's name class,
 * and the tag only counts when whitespace, `/>` or `>` follows the name. A quoted attribute value
 * may contain `>` when its closing quote exists, a comment or CDATA section is one unit, and the
 * content of a raw text element is skipped to its end tag, or to the end of the input when there
 * is none, which is where the parser stops too; so does `<plaintext>`. A `<` that opens no tag is
 * text. Searches for a delimiter that is not there are remembered, so an input full of
 * unterminated quotes or comments does not rescan its suffix once per opener.
 */
export function scanMarkup(html: string): { unclosedTags: number; textRuns: number } {
    const stack: string[] = [];
    let textRuns = 0;
    const absent = new Set<string>();
    const find = (needle: string, from: number): number => {
        if (absent.has(needle)) {
            return -1;
        }
        const at = html.indexOf(needle, from);
        if (at === -1) {
            absent.add(needle);
        }
        return at;
    };

    let i = 0;
    while (i < html.length) {
        const lt = html.indexOf('<', i);
        if (lt === -1) {
            textRuns++;
            break;
        }
        if (lt > i) {
            textRuns++;
        }
        if (html.startsWith('<!--', lt)) {
            const end = find('-->', lt + 4);
            i = end === -1 ? lt + 4 : end + 3;
            continue;
        }
        if (html.startsWith('<![CDATA[', lt)) {
            const end = find(']]>', lt + 9);
            i = end === -1 ? lt + 9 : end + 3;
            continue;
        }
        const closing = html.charCodeAt(lt + 1) === 47;
        const nameStart = lt + (closing ? 2 : 1);
        if (!isAsciiLetter(html.charCodeAt(nameStart))) {
            // Not a tag: a bare "<" in prose, a doctype, a processing instruction.
            i = lt + 1;
            continue;
        }
        TAG_NAME.lastIndex = nameStart;
        TAG_NAME.test(html);
        const nameEnd = TAG_NAME.lastIndex;
        const name = html.slice(nameStart, nameEnd);

        let gt = -1;
        let selfClosing = false;
        let attributesEnd = nameEnd;
        const after = html.charCodeAt(nameEnd);
        if (after === 62) {
            gt = nameEnd;
        } else if (after === 47 && html.charCodeAt(nameEnd + 1) === 62) {
            gt = nameEnd + 1;
            selfClosing = true;
        } else if (/^\s$/.test(html.charAt(nameEnd))) {
            for (let p = nameEnd; p < html.length; p++) {
                const code = html.charCodeAt(p);
                if (code === 62) {
                    gt = p;
                    break;
                }
                if (code === 34 || code === 39) {
                    const close = find(html.charAt(p), p + 1);
                    if (close !== -1) {
                        p = close;
                    }
                }
            }
            if (gt !== -1) {
                // The whitespace and a slash in front of the ">" are outside the attributes
                attributesEnd = gt;
                if (html.charCodeAt(gt - 1) === 47) {
                    selfClosing = true;
                    attributesEnd--;
                }
                while (attributesEnd > nameEnd && /^\s$/.test(html.charAt(attributesEnd - 1))) {
                    attributesEnd--;
                }
            }
        } else {
            // Something else follows the name, so the parser's pattern does not match here.
            i = lt + 1;
            continue;
        }
        if (gt === -1) {
            // Without a ">" no tag matches here or anywhere after, so the rest is text.
            textRuns++;
            break;
        }
        i = gt + 1;

        if (closing) {
            closeElement(stack, name);
            continue;
        }
        // A slash after an unquoted value is part of that value, so the tag stays open.
        if (selfClosing && !VOID_TAGS.has(name) && endsWithUnquotedValue(html.slice(nameEnd, attributesEnd))) {
            selfClosing = false;
        }
        // A start tag keeps closing open elements for as long as the new top is one it closes too,
        // so "<tr>" inside "<tr><td>" closes the cell and then the row.
        while (!selfClosing && stack.length && CLOSED_BY_OPENING.get(stack[stack.length - 1] as string)?.has(name)) {
            stack.pop();
        }
        const lower = name.toLowerCase();
        if (lower === 'plaintext') {
            // Everything after it is its text, and it stays open unless written self-closing.
            if (!selfClosing) {
                stack.push(name);
            }
            break;
        }
        if (RAW_TEXT_TAGS.has(lower)) {
            const end = findRawTextEnd(html, name, gt + 1, find);
            const endGt = end === -1 ? -1 : html.indexOf('>', end);
            if (endGt === -1) {
                // The content runs to the end of the input, and the parser stops there.
                if (!selfClosing) {
                    stack.push(name);
                }
                break;
            }
            i = endGt + 1;
            continue;
        }
        if (selfClosing || VOID_TAGS.has(name)) {
            continue;
        }
        stack.push(name);
    }
    return { unclosedTags: stack.length, textRuns };
}

/** True when markup is shaped badly enough that parsing it is not worth the time. */
export function isPathologicalHtml(html: string): boolean {
    const { unclosedTags, textRuns } = scanMarkup(html);
    return unclosedTags > MAX_UNCLOSED_TAGS || textRuns > MAX_TEXT_RUNS;
}

export function segmentHtmlBlocks(html: string, mimePart: string): HtmlSegmentation {
    const patterns = loadPatterns();

    let root: HTMLElement;
    try {
        if (isPathologicalHtml(html)) {
            // Degrade to a single visible block rather than spending seconds in the parser. Nothing
            // is lost: the caller still receives the whole body, just unsegmented.
            throw new Error('unbalanced markup');
        }
        root = parse(html, { comment: false });
    } catch {
        // A parse failure must still yield the content, as one unknown block.
        //
        // `content` is the block's projected text, and everything downstream reads it: `toSegments`
        // drops segments whose text is blank, and the never-empty invariant guard tests it too.
        // Leaving it empty, which is what this did, meant a malformed body carrying authored text
        // came back as zero visible segments, zero hidden segments and a lone `html_parse_error`.
        // Total content loss whose only trace was a warning.
        //
        // `text` stays the raw HTML so blocks still tile the source exactly.
        const projected = stripTagsToText(html);
        return {
            source: html,
            degraded: true,
            blocks: [
                {
                    index: 0,
                    kind: 'unknown',
                    representation: 'html',
                    mimePart,
                    text: html,
                    content: projected,
                    start: 0,
                    end: html.length,
                    html,
                    features: computeFeatures(projected, { index: 0, total: 1, start: 0, totalChars: html.length, quoteDepth: 0 }),
                    evidence: []
                }
            ]
        };
    }

    const runs: { run: InlineRun; domPath: string }[] = [];

    /**
     * Depth cap.
     *
     * Real mail nests deeply: a long thread quoted by Outlook Web inside Gmail can reach thirty
     * levels. Five thousand unclosed divs is not real mail, and walking it made the per block
     * ancestor and descendant scans quadratic, taking six seconds. Beyond this depth the remaining
     * subtree is emitted as a single run rather than descended into, so content is still returned.
     */
    const MAX_DEPTH = 150;

    const walk = (node: HTMLElement, ancestors: Ancestor[], path: string) => {
        if (ancestors.length > MAX_DEPTH) {
            if (node.childNodes.length) {
                runs.push({ run: { nodes: [...node.childNodes], ancestors: [...ancestors] }, domPath: path });
            }
            return;
        }
        let pending: Node[] = [];
        let pendingIndex = 0;

        const flush = () => {
            if (pending.length) {
                runs.push({ run: { nodes: pending, ancestors: [...ancestors] }, domPath: `${path}/${pendingIndex}` });
                pending = [];
            }
        };

        node.childNodes.forEach((child, childIndex) => {
            if (isElement(child)) {
                const tag = child.rawTagName?.toLowerCase() ?? '';
                if (INVISIBLE_TAGS.has(tag)) {
                    return;
                }
                if (BLOCK_TAGS.has(tag)) {
                    flush();
                    const matches = patterns.htmlSelectors.filter(pattern => elementMatches(child, selectorFor(pattern.selector)));
                    if (hasTopBorder(child)) {
                        matches.push({
                            id: 'outlook_border_separator',
                            client: 'outlook-desktop',
                            role: 'separator',
                            strength: 0.6,
                            selector: '[style*=border-top]',
                            prevalence: 0.03
                        });
                    }
                    walk(child, [...ancestors, { element: child, matches }], `${path}/${childIndex}`);
                    return;
                }
            }
            if (!pending.length) {
                pendingIndex = childIndex;
            }
            pending.push(child);
        });

        flush();

        // An empty block element still carries structural meaning, for example an <hr> used as a
        // reply separator, so it becomes a block of its own.
        if (!node.childNodes.length) {
            const tag = node.rawTagName?.toLowerCase();
            if (tag === 'hr' || tag === 'br') {
                runs.push({ run: { nodes: [node], ancestors: [...ancestors] }, domPath: path });
            }
        }
    };

    walk(root, [], '');

    const blocks: Block[] = [];
    let previousEnd = 0;

    for (const { run, domPath } of runs) {
        // Loops rather than Math.min/max over a spread. A run of an HTML document can hold more
        // nodes than V8 allows call arguments, and the resulting RangeError would degrade the whole
        // message for no reason.
        let nodeStart = Infinity;
        let nodeEnd = -Infinity;
        for (const node of run.nodes) {
            const range = node.range;
            if (!range) {
                continue;
            }
            if (range[0] < nodeStart) {
                nodeStart = range[0];
            }
            if (range[1] > nodeEnd) {
                nodeEnd = range[1];
            }
        }
        if (nodeStart === Infinity) {
            continue;
        }
        if (nodeEnd <= previousEnd) {
            continue;
        }
        // Extend backwards so that markup between blocks belongs to exactly one block.
        const start = Math.min(previousEnd, nodeStart);
        const text = projectText(run.nodes);
        const { tags, classes } = collectTagsAndClasses(run.nodes, run.ancestors);
        const blockquoteDepth = run.ancestors.filter(ancestor => ancestor.element.rawTagName?.toLowerCase() === 'blockquote').length;
        const evidence = evidenceFromAncestry(run.ancestors);
        const kind = kindFor(run.nodes, run.ancestors, text, evidence);
        if (kind === 'reply_header' && !evidence.some(item => item.kind === 'reply-anchor' || item.kind === 'attribution')) {
            const attribution = detectAttributionLine(text);
            if (attribution) {
                evidence.push(attribution);
            }
        }
        let authoredLinesBeforeAnchor = 0;
        if (kind === 'quoted_header_block') {
            const lines = text.split('\n').map(line => line.trim());
            const match = detectQuotedHeaderBlock(lines);
            if (match) {
                evidence.push(match.evidence);
                // Outlook-era HTML puts the sign-off, the separator line and the old headers in one
                // <font> run divided only by <br>, so the block also holds what the sender typed
                // above them. Counted here so the rules can keep such a block visible; measured on
                // the corpus, whole replies ("Same here, sorry, Anu") were hidden this way.
                for (let i = 0; i < match.startLine; i++) {
                    const line = lines[i] as string;
                    if (line && !detectAttributionLine(line) && !detectRuleSeparator(line)) {
                        authoredLinesBeforeAnchor++;
                    }
                }
            }
        }
        if (kind === 'forward_header') {
            for (const line of firstLines(text)) {
                const forward = detectForwardMarker(line);
                if (forward) {
                    evidence.push(forward);
                    break;
                }
            }
        }

        blocks.push({
            index: blocks.length,
            kind,
            representation: 'html',
            mimePart,
            text: html.slice(start, nodeEnd),
            content: text,
            start,
            end: nodeEnd,
            html: html.slice(nodeStart, nodeEnd),
            domPath,
            features: computeFeatures(text, {
                index: blocks.length,
                total: runs.length,
                start,
                totalChars: html.length,
                quoteDepth: blockquoteDepth,
                blockquoteDepth,
                elementCount: run.nodes.filter(isElement).length,
                tags,
                classes,
                hasTopBorder: run.ancestors.some(ancestor => hasTopBorder(ancestor.element)),
                linkCount: countTag(run.nodes, 'a'),
                imageCount: countTag(run.nodes, 'img')
            }),
            evidence
        });
        (blocks[blocks.length - 1] as Block).features.authoredLinesBeforeAnchor = authoredLinesBeforeAnchor;
        previousEnd = nodeEnd;
    }

    // Trailing markup belongs to the last block, so that the blocks tile the whole document.
    if (blocks.length) {
        const last = blocks[blocks.length - 1] as Block;
        if (last.end < html.length) {
            last.end = html.length;
            last.text = html.slice(last.start, html.length);
        }
    } else if (html.length) {
        blocks.push({
            index: 0,
            kind: 'blank',
            representation: 'html',
            mimePart,
            text: html,
            content: '',
            start: 0,
            end: html.length,
            html,
            features: computeFeatures('', { index: 0, total: 1, start: 0, totalChars: html.length, quoteDepth: 0 }),
            evidence: []
        });
    }

    // The position feature was computed from raw markup offsets, so a block sitting after a large
    // <style> element or an MSO conditional began life "late" in the document even when it is the
    // first thing the reader sees. The signature shape and disclaimer detectors gate on position,
    // which made them near blind exactly in the heavy markup mail where they matter most. Recompute
    // from the projected text, which is the document the reader actually reads.
    const totalContentChars = blocks.reduce((sum, block) => sum + block.content.length, 0);
    let contentBefore = 0;
    for (const block of blocks) {
        block.features.position = totalContentChars > 0 ? contentBefore / totalContentChars : 0;
        contentBefore += block.content.length;
    }

    // An embedded header block split across sibling elements. Outlook desktop emits each
    // From/Sent/To/Subject field as its own <p class=MsoNormal>, so no single block ever
    // accumulates the three roles the detector needs and the strongest Outlook anchor was missed
    // for exactly the client that produces it most. The plain text segmenter scans its whole line
    // array for this shape; give the HTML path the same cross-block view by scanning a synthetic
    // line array that concatenates the blocks' projected lines, with a blank line at each block
    // boundary so the detector's gap rule sees the paragraph breaks the reader sees.
    const RE_KINDABLE = new Set<BlockKind>(['paragraph', 'table', 'list']);
    const lineTexts: string[] = [];
    const lineOwners: number[] = [];
    for (const block of blocks) {
        // Whitespace-only blocks add no line of their own. GMX puts each header field in its own
        // element with whitespace blocks between them, and a boundary for every one of those left
        // gaps wider than the detector's rule allows, so its header block was never found.
        if (block.features.isAllBlank) {
            continue;
        }
        for (const line of block.content.split('\n')) {
            lineTexts.push(line.trim());
            lineOwners.push(block.index);
        }
        lineTexts.push('');
        lineOwners.push(block.index);
    }
    // First and last non-blank line of each block, so full coverage is a range check rather than a
    // rescan of the line array, which would go quadratic when many header chains appear.
    const blockLineBounds = new Map<number, { first: number; last: number }>();
    for (let i = 0; i < lineTexts.length; i++) {
        if (!lineTexts[i]) {
            continue;
        }
        const owner = lineOwners[i] as number;
        const bounds = blockLineBounds.get(owner);
        if (!bounds) {
            blockLineBounds.set(owner, { first: i, last: i });
        } else {
            bounds.last = i;
        }
    }
    let scanFrom = 0;
    while (scanFrom < lineTexts.length) {
        const match = detectQuotedHeaderBlock(lineTexts, scanFrom);
        if (!match) {
            break;
        }
        const covered = new Set<number>();
        for (let i = match.startLine; i <= match.endLine; i++) {
            covered.add(lineOwners[i] as number);
        }
        let evidenceAttached = false;
        for (const owner of covered) {
            const block = blocks[owner] as Block;
            // Only blocks the header chain fully covers are re-kinded: a block that also holds
            // other content is not itself a header block, and re-kinding it would let the region
            // rules treat its authored text as part of the anchor.
            const bounds = blockLineBounds.get(owner);
            const fullyCovered = bounds !== undefined && bounds.first >= match.startLine && bounds.last <= match.endLine;
            if (!fullyCovered || !RE_KINDABLE.has(block.kind)) {
                continue;
            }
            block.kind = 'quoted_header_block';
            if (!evidenceAttached && !block.evidence.some(item => item.kind === 'reply-anchor')) {
                block.evidence.push(match.evidence);
                evidenceAttached = true;
            }
        }
        scanFrom = match.endLine + 1;
    }

    for (const block of blocks) {
        if (block.kind === 'blank' || block.features.isAllBlank) {
            continue;
        }
        const nonBlankLines = block.content.split('\n').filter(line => line.trim());

        // An attribution that leads a larger block. The text segmenter tests every line and splits
        // the attribution into its own block; here the block cannot be split, so the evidence is
        // attached without changing the kind. The kind matters: anchor adoption and the region
        // rules treat an anchor-kinded block as client boilerplate, and this block also holds the
        // material that follows the attribution. Only the first non-blank line is tested, so
        // nothing the sender wrote can sit above the anchor inside the same block, which is what
        // keeps the unmarked-history sweep from hiding authored text. Joining wrapped lines before
        // matching was measured and rejected; see the split attribution test in segment.test.ts.
        if (
            nonBlankLines.length > 1 &&
            RE_KINDABLE.has(block.kind) &&
            !block.evidence.some(item => item.kind === 'reply-anchor' || item.kind === 'attribution')
        ) {
            // The detector owns the length limit, after dropping mailto URLs.
            const attribution = detectAttributionLine(nonBlankLines[0] as string);
            if (attribution) {
                block.evidence.push(attribution);
            }
        }

        // A separator line drawn as text. The plain text path detects these; in HTML the same
        // underscore rule arrives inside a paragraph element. Only a block that is nothing but the
        // rule is re-kinded, and the evidence stays at its weak strength, so it can anchor only
        // through the corroboration rule that requires an embedded header block right after it.
        if (block.kind === 'paragraph' && nonBlankLines.length === 1) {
            const separator = detectRuleSeparator((nonBlankLines[0] as string).trim());
            if (separator) {
                block.kind = 'separator';
                block.evidence.push(separator);
            }
        }
    }

    // A bare <hr> is the same boundary drawn with markup. It carries the same weak strength and is
    // useful the same single way: corroborated by an embedded header block that follows it.
    for (const block of blocks) {
        if (block.kind === 'separator' && !block.evidence.some(item => item.kind === 'separator')) {
            block.evidence.push({ id: 'html:hr_separator', kind: 'separator', strength: 0.6 });
        }
    }

    // Block level footer evidence, once positions are known.
    //
    // These detectors were originally wired into the plain text segmenter only, which meant HTML
    // blocks never received signature or disclaimer evidence at all. Since most messages are HTML
    // primary, that alone accounted for signature recall of 2.5 percent and disclaimer recall of
    // zero against the reference set.
    for (const block of blocks) {
        block.features.indexFromEnd = blocks.length - 1 - block.index;
        if (block.kind === 'blank' || block.features.isAllBlank) {
            continue;
        }
        const lines = block.content.split('\n');
        for (const line of lines) {
            const delimiter = detectSignatureDelimiter(line.trim());
            if (delimiter) {
                block.evidence.push(delimiter);
                break;
            }
        }
        for (const evidence of detectSignaturePhrases(lines)) {
            block.evidence.push(evidence);
        }
        const announcement = detectInlineAnnouncement(lines);
        if (announcement) {
            block.evidence.push(announcement);
        }
        const shape = detectSignatureShape(block.features);
        if (shape) {
            block.evidence.push(shape);
        }
        for (const evidence of detectDisclaimer(block.content, block.features)) {
            block.evidence.push(evidence);
        }
    }

    return { source: html, blocks, degraded: false };
}
