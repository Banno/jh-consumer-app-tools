// SPDX-FileCopyrightText: 2025 Jack Henry
//
// SPDX-License-Identifier: Apache-2.0

/**
 * Checks the markup this repository writes against the API that the installed `@jack-henry/jh-elements`
 * declares in its `custom-elements.json`. A dependency bump that removes a slot, removes an attribute or
 * narrows an attribute's options fails here instead of silently rendering nothing in the browser.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

interface ElementApi {
  /** Declared attributes mapped to their enumerated options, or `null` when the type is not an enumeration. */
  attributes: Map<string, string[] | null> | undefined;
  slots: Set<string> | undefined;
}

interface MarkupAttribute {
  name: string;
  /** `undefined` for a valueless attribute. */
  value: string | undefined;
}

interface MarkupElement {
  tag: string;
  attributes: MarkupAttribute[];
  parentTag: string | undefined;
}

const DYNAMIC_VALUE = '__EXPR__';

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

const GLOBAL_ATTRIBUTES = new Set([
  'autofocus',
  'class',
  'contenteditable',
  'dir',
  'draggable',
  'exportparts',
  'hidden',
  'id',
  'inert',
  'lang',
  'nonce',
  'part',
  'popover',
  'role',
  'slot',
  'spellcheck',
  'style',
  'tabindex',
  'title',
  'translate',
]);

const MARKUP_TOKEN =
  /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;

const ATTRIBUTE_TOKEN = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

const SCANNED_EXTENSIONS = new Set(['.ts', '.js', '.html']);

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const projectsRoot = join(packageRoot, '..');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function recordsOf(value: unknown): Record<string, unknown>[] | undefined {
  return Array.isArray(value) ? value.filter(isRecord) : undefined;
}

/**
 * Reads the options of an attribute whose type is a union of string or number literals.
 *
 * @param typeText - The type as written in the manifest, e.g. `'small' | 'medium' | null`.
 * @returns The literal options, or `null` when the type is anything other than a literal union.
 */
function enumeratedOptions(typeText: string): string[] | null {
  const members = typeText
    .split('|')
    .map((member) => member.trim())
    .filter((member) => member !== 'null');
  const options: string[] = [];
  for (const member of members) {
    const quoted = /^(['"])(.*)\1$/.exec(member);
    if (quoted) {
      options.push(quoted[2]);
    } else if (/^\d+$/.test(member)) {
      options.push(member);
    } else {
      return null;
    }
  }
  return options.length > 0 ? options : null;
}

function readAttributes(declaration: Record<string, unknown>): ElementApi['attributes'] {
  const entries = recordsOf(declaration.attributes);
  if (!entries) {
    return undefined;
  }
  const attributes = new Map<string, string[] | null>();
  for (const entry of entries) {
    if (typeof entry.name !== 'string') {
      continue;
    }
    const typeText = isRecord(entry.type) && typeof entry.type.text === 'string' ? entry.type.text : '';
    attributes.set(entry.name, enumeratedOptions(typeText));
  }
  return attributes;
}

function readSlots(declaration: Record<string, unknown>): ElementApi['slots'] {
  const entries = recordsOf(declaration.slots);
  if (!entries) {
    return undefined;
  }
  const slots = new Set<string>();
  for (const entry of entries) {
    if (typeof entry.name === 'string') {
      slots.add(entry.name);
    }
  }
  return slots;
}

/**
 * Indexes the elements of a Custom Elements Manifest by tag name.
 *
 * @param manifest - The parsed `custom-elements.json`.
 * @returns The declared attributes and slots of every custom element in the manifest.
 */
function readManifest(manifest: unknown): Map<string, ElementApi> {
  const elements = new Map<string, ElementApi>();
  const modules = isRecord(manifest) ? recordsOf(manifest.modules) : undefined;
  for (const moduleEntry of modules ?? []) {
    for (const declaration of recordsOf(moduleEntry.declarations) ?? []) {
      if (typeof declaration.tagName === 'string') {
        elements.set(declaration.tagName, {
          attributes: readAttributes(declaration),
          slots: readSlots(declaration),
        });
      }
    }
  }
  return elements;
}

function loadInstalledManifest(): Map<string, ElementApi> {
  const manifestPath = createRequire(import.meta.url).resolve('@jack-henry/jh-elements/custom-elements.json');
  return readManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
}

function findHtmlTemplates(root: ts.Node): ts.TaggedTemplateExpression[] {
  const templates: ts.TaggedTemplateExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) && node.tag.text === 'html') {
      templates.push(node);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return templates;
}

/**
 * Flattens a lit `html` template to plain markup. Expressions become a placeholder, except `html` templates
 * nested in an expression, which are spliced in place so their elements keep the parent they render under.
 */
function templateMarkup(template: ts.TaggedTemplateExpression): string {
  const literal = template.template;
  if (ts.isNoSubstitutionTemplateLiteral(literal)) {
    return literal.text;
  }
  let markup = literal.head.text;
  for (const span of literal.templateSpans) {
    const nested = findHtmlTemplates(span.expression);
    markup += nested.length > 0 ? nested.map(templateMarkup).join('') : DYNAMIC_VALUE;
    markup += span.literal.text;
  }
  return markup;
}

function markupDocuments(fileName: string, source: string): string[] {
  if (extname(fileName) === '.html') {
    return [source];
  }
  const scriptKind = extname(fileName) === '.js' ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind);
  return findHtmlTemplates(file).map(templateMarkup);
}

function parseAttributes(text: string): MarkupAttribute[] {
  return Array.from(text.matchAll(ATTRIBUTE_TOKEN), (match) => ({
    name: match[1],
    value: match[2] ?? match[3] ?? match[4],
  }));
}

function parseMarkup(markup: string): MarkupElement[] {
  const elements: MarkupElement[] = [];
  const openTags: string[] = [];
  for (const match of markup.matchAll(MARKUP_TOKEN)) {
    const [, closingTag, openingTag, attributeText = '', selfClosing] = match;
    if (closingTag) {
      const index = openTags.lastIndexOf(closingTag);
      if (index !== -1) {
        openTags.length = index;
      }
    } else if (openingTag) {
      elements.push({
        tag: openingTag,
        attributes: parseAttributes(attributeText),
        parentTag: openTags.at(-1),
      });
      if (!selfClosing && !VOID_ELEMENTS.has(openingTag)) {
        openTags.push(openingTag);
      }
    }
  }
  return elements;
}

function isStatic(value: string | undefined): value is string {
  return value !== undefined && value !== '' && !value.includes(DYNAMIC_VALUE);
}

function isGlobalAttribute(name: string): boolean {
  return GLOBAL_ATTRIBUTES.has(name) || name.startsWith('aria-') || name.startsWith('data-');
}

function slotViolation(element: MarkupElement, parent: ElementApi, value: string): string | undefined {
  if (!parent.slots || parent.slots.has(value)) {
    return undefined;
  }
  return `<${element.tag} slot="${value}"> is not a slot of <${element.parentTag}> (slots: ${[...parent.slots].join(', ')})`;
}

function attributeViolations(element: MarkupElement, api: ElementApi): string[] {
  const violations: string[] = [];
  if (!api.attributes) {
    return violations;
  }
  for (const { name, value } of element.attributes) {
    if (name.startsWith('@') || name.startsWith('.')) {
      continue;
    }
    const attribute = name.startsWith('?') ? name.slice(1) : name;
    if (isGlobalAttribute(attribute)) {
      continue;
    }
    if (!api.attributes.has(attribute)) {
      violations.push(`<${element.tag}> does not declare attribute "${attribute}"`);
      continue;
    }
    const options = api.attributes.get(attribute);
    if (options && isStatic(value) && !options.includes(value)) {
      violations.push(`<${element.tag} ${attribute}="${value}"> is not one of: ${options.join(', ')}`);
    }
  }
  return violations;
}

function findViolations(elements: MarkupElement[], manifest: Map<string, ElementApi>): string[] {
  const violations: string[] = [];
  for (const element of elements) {
    const parent = element.parentTag ? manifest.get(element.parentTag) : undefined;
    const slot = element.attributes.find((attribute) => attribute.name === 'slot');
    if (parent && isStatic(slot?.value)) {
      const violation = slotViolation(element, parent, slot.value);
      if (violation) {
        violations.push(violation);
      }
    }
    const api = manifest.get(element.tag);
    if (api) {
      violations.push(...attributeViolations(element, api));
    }
  }
  return violations;
}

function sourceFiles(directory: string, accepts: (path: string) => boolean = () => true): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .map((entry) => join(directory, entry))
    .filter((path) => SCANNED_EXTENSIONS.has(extname(path)) && !path.endsWith('.d.ts') && accepts(path));
}

function isShippedComponent(path: string): boolean {
  const segments = path.split(sep);
  return !segments.includes('jha-wc') && !segments.includes('__test__') && !/\.test\.[jt]s$/.test(path);
}

const manifest = loadInstalledManifest();

const htmlSource = (markup: string): string => `const view = html\`${markup}\`;`;

const sourceGroups: Record<string, string[]> = {
  'jh-consumer-tools components': sourceFiles(join(packageRoot, 'components'), isShippedComponent),
  'development-sandbox': [
    ...sourceFiles(join(projectsRoot, 'development-sandbox', 'src')),
    join(projectsRoot, 'development-sandbox', 'index.html'),
  ],
  'example-consumer-app': [
    ...sourceFiles(join(projectsRoot, 'create-consumer-app', 'example-consumer-app', 'src')),
    join(projectsRoot, 'create-consumer-app', 'example-consumer-app', 'index.html'),
  ],
};

describe('jh-elements contract checker', () => {
  const check = (markup: string): string[] =>
    findViolations(markupDocuments('fixture.ts', htmlSource(markup)).flatMap(parseMarkup), manifest);

  it('accepts slots, attributes and options the element declares', () => {
    expect(
      check(
        '<jh-list-item show-divider divider-inset="24" tabindex="0"><span slot="jh-list-item-left"></span><p>text</p></jh-list-item>',
      ),
    ).toEqual([]);
  });

  it('flags a slot the parent element does not declare', () => {
    expect(check('<jh-list-item><div slot="jh-list-item-content">Jack</div></jh-list-item>')).toEqual([
      expect.stringContaining('slot="jh-list-item-content"'),
    ]);
  });

  it('flags an attribute the element does not declare', () => {
    expect(check('<jh-button labell="Save"></jh-button>')).toEqual([expect.stringContaining('"labell"')]);
  });

  it('flags an option the attribute does not declare', () => {
    expect(check('<jh-button appearance="loud"></jh-button>')).toEqual([expect.stringContaining('appearance="loud"')]);
  });

  it('checks boolean-bound attributes by name', () => {
    expect(check('<jh-list-item ?show-dividers=${true}></jh-list-item>')).toEqual([
      expect.stringContaining('"show-dividers"'),
    ]);
  });

  it('skips values and bindings it cannot evaluate', () => {
    expect(
      check('<jh-button appearance=${a} size="${b}" @click=${() => { this.done = true; }} .value=${v}></jh-button>'),
    ).toEqual([]);
  });

  it('ignores slot attributes whose parent is not a jh-elements element', () => {
    expect(
      check(
        '<jh-consumer-card-header><jh-button slot="jh-card-header-right"></jh-button></jh-consumer-card-header><button><i slot="jh-button-icon"></i></button>',
      ),
    ).toEqual([]);
  });

  it('only treats the direct parent as the slot owner', () => {
    expect(check('<jh-card><div><span slot="not-a-card-slot"></span></div></jh-card>')).toEqual([]);
  });

  it('keeps nested templates under the element they render in', () => {
    const source = htmlSource(
      '<jh-list-item>${items.map((item) => html`<div slot="jh-list-item-content">${item}</div>`)}</jh-list-item>',
    );
    expect(findViolations(markupDocuments('fixture.ts', source).flatMap(parseMarkup), manifest)).toEqual([
      expect.stringContaining('slot="jh-list-item-content"'),
    ]);
  });

  it('does not confuse void elements or comments with open elements', () => {
    expect(
      check(
        '<jh-card><img slot="jh-card-media" src="a.png"><!-- <jh-card> --><footer slot="jh-card-footer"></footer></jh-card>',
      ),
    ).toEqual([]);
  });
});

describe('jh-elements usage in this repository', () => {
  describe.each(Object.entries(sourceGroups))('%s', (_group, files) => {
    it('uses jh-elements markup', () => {
      const elements = files.flatMap((file) => markupDocuments(file, readFileSync(file, 'utf8')).flatMap(parseMarkup));
      expect(elements.some((element) => manifest.has(element.tag))).toBe(true);
    });

    it.each(files.map((file) => [relative(projectsRoot, file), file]))(
      '%s matches the installed jh-elements API',
      (_name, file) => {
        const elements = markupDocuments(file, readFileSync(file, 'utf8')).flatMap(parseMarkup);
        expect(findViolations(elements, manifest)).toEqual([]);
      },
    );
  });
});
