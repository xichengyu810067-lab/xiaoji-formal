"""Builds the website's two fonts, under website/assets/fonts/. The website loads no font from another host.

The website reads in a rounded sans (styles.css, --font) and keeps a handwriting for 小吉's voice (--font-hand).
Both are subsets that hold only the characters the website's own files use; anything else (an AI support answer,
say) shows in the visitor's own font.

  chiron-goround-tc.woff2 the reading font: 昭源環方 (Chiron GoRound TC 1.002, SIL Open Font License 1.1), one
                          variable file for weights 400 to 800. The licence reserves no font name, so the
                          subset keeps the name. chiron-goround-tc.OFL.txt carries the notice and the licence.
  xiaoji-hand.woff2       the handwriting 小吉's own voice uses: the headings, the speech card, the companion
                          bubble, the brand and the hand-drawn symbols. Every page downloads this one.
  xiaoji-hand-more.woff2  the handwriting of every other character of the website. A page downloads it only
                          when a handwritten element shows a character the file above lacks, so a heading that
                          gains a new character still shows in one handwriting until the fonts are rebuilt.

Which elements are handwritten is read from the stylesheets: every rule that sets
`font-family: var(--font-hand...)`. The text of the elements those rules match in the pages, every
data-companion line and the scripts in VOICE_SCRIPTS make xiaoji-hand.woff2.

The handwriting is a subset of 辰宇落雁體 (ChenYuluoyan 2.0 Thin, SIL Open Font License 1.1). Its licence
reserves the names "辰宇落雁" and "Chenyuluoyan", and a subset is a Modified Version, so the subset is renamed
"Xiaoji Hand". OFL.txt carries its copyright notice and the licence.

  pip install -r scripts/requirements-site-font.txt
  python scripts/build-site-font.py --source ChenYuluoyan-2.0-Thin.ttf --reading-source "ChironGoRoundTC[wght].ttf"

Download the handwriting from https://github.com/Chenyu-otf/chenyuluoyan_thin/releases/tag/v2.0 and the reading
font from https://github.com/google/fonts/tree/c57a8e82945a6b983ee21e35c1c5360fa71c7fd7/ofl/chirongoroundtc.
The script checks both SHA-256 sums and writes the three fonts, xiaoji-hand.chars.txt (every website character
the build considered, for both fonts), xiaoji-hand.voice.txt (the ones in xiaoji-hand.woff2) and the @font-face
rules in styles.css, between the generated:site-font markers; test/siteFont.test.js compares them with the
website's text. Run it again whenever the website gains characters the fonts do not cover, or a heading, a
speech line or a companion line changes.
"""
import argparse
import hashlib
import pathlib
import re
from html.parser import HTMLParser

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = pathlib.Path(__file__).resolve().parent.parent
WEBSITE = ROOT / 'website'
SOURCE_SHA256 = '1289e42a6d1ec995d0cb23aee89efc69fc95749fbd54a610057a3e992dc453db'
READING_SHA256 = '47cd5ff5153799d4c0d05bcc64da849e13b8eb842e46728a66bf2d52c480231f'
# The weights the stylesheets ask for: 400 for text, 600 to 800 for labels, buttons and numbers.
READING_WEIGHTS = (400, 800)
FONTS = WEBSITE / 'assets' / 'fonts'
VOICE_FONT = FONTS / 'xiaoji-hand.woff2'
MORE_FONT = FONTS / 'xiaoji-hand-more.woff2'
READING_FONT = FONTS / 'chiron-goround-tc.woff2'
CHARS_PATH = FONTS / 'xiaoji-hand.chars.txt'
VOICE_PATH = FONTS / 'xiaoji-hand.voice.txt'
STYLES_PATH = WEBSITE / 'styles.css'
TEXT_SUFFIXES = {'.html', '.js', '.css'}
EXTRA = '　、。，．：；？！「」『』（）《》〈〉…—～・％＋－＝／０１２３４５６７８９'
# Scripts whose text ends up in a handwritten element: the speech card's lines (app.js) and the icons of the
# day/night switch (siteChrome.js, theme.js). Their whole text counts, which is a little more than needed.
VOICE_SCRIPTS = ('app.js', 'siteChrome.js', 'theme.js')
# The generated seo-head block (title, description, link preview tags, structured data) is never drawn on the page,
# so the font does not need its characters (scripts/render-website-seo.js writes it).
SEO_HEAD = re.compile(r'<!-- generated:seo-head:start -->.*?<!-- generated:seo-head:end -->', re.DOTALL)
CSS_COMMENT = re.compile(r'/\*.*?\*/', re.DOTALL)
HAND_RULE = re.compile(r'([^{}]+)\{[^{}]*var\(--font-hand[^{}]*\}')
FONT_BLOCK = re.compile(r'/\* generated:site-font:start \*/.*?/\* generated:site-font:end \*/', re.DOTALL)
VOID_TAGS = {'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'}


def website_files():
    for path in sorted(WEBSITE.rglob('*')):
        if path.suffix in TEXT_SUFFIXES and path.is_file() and 'games' not in path.relative_to(WEBSITE).parts:
            yield path


def website_text(path):
    return SEO_HEAD.sub('', path.read_text(encoding='utf-8'))


def website_characters():
    chars = {chr(code) for code in range(0x20, 0x7F)} | set(EXTRA)
    for path in website_files():
        chars |= set(website_text(path))
    return {char for char in chars if ord(char) >= 0x20}


def parse_selector(text):
    """`.hero h1` or `main > h1` as a list of (tag, classes, combinator with the part before)."""
    parts = []
    combinator = ' '
    for token in re.findall(r'>|[^\s>]+', text.strip()):
        if token == '>':
            combinator = '>'
            continue
        token = re.sub(r'::?[\w-]+(\([^)]*\))?|\[[^\]]*\]', '', token)
        tag = re.match(r'[a-zA-Z][\w-]*', token)
        parts.append((tag.group(0).lower() if tag else None, frozenset(re.findall(r'\.([\w-]+)', token)), combinator))
        combinator = ' '
    return parts


def hand_selectors():
    """The selectors of every rule that puts an element in the handwriting."""
    selectors = []
    for path in website_files():
        if path.suffix != '.css':
            continue
        for rule in HAND_RULE.finditer(CSS_COMMENT.sub('', path.read_text(encoding='utf-8'))):
            selectors += [parse_selector(selector) for selector in rule.group(1).split(',') if selector.strip()]
    return selectors


def selector_matches(elements, parts):
    """Whether the last of `elements` (the open elements, outermost first) matches the selector."""
    def walk(index, part):
        tag, classes, combinator = parts[part]
        if (tag is not None and elements[index][0] != tag) or not classes <= elements[index][1]:
            return False
        if part == 0:
            return True
        if combinator == '>':
            return index > 0 and walk(index - 1, part - 1)
        return any(walk(above, part - 1) for above in range(index - 1, -1, -1))
    return walk(len(elements) - 1, len(parts) - 1)


class VoiceText(HTMLParser):
    """Collects the text inside handwritten elements, and every data-companion line."""

    def __init__(self, selectors):
        super().__init__(convert_charrefs=True)
        self.selectors = selectors
        self.open = []
        self.chars = set()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.chars |= set(attrs.get('data-companion') or '')
        if tag in VOID_TAGS:
            return
        element = (tag, frozenset((attrs.get('class') or '').split()))
        elements = [entry[:2] for entry in self.open] + [element]
        voiced = bool(self.open and self.open[-1][2]) or any(selector_matches(elements, parts) for parts in self.selectors)
        self.open.append((*element, voiced))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for index in range(len(self.open) - 1, -1, -1):
            if self.open[index][0] == tag:
                del self.open[index:]
                break

    def handle_data(self, data):
        if self.open and self.open[-1][2]:
            self.chars |= set(data)


def voice_characters():
    chars = {chr(code) for code in range(0x20, 0x7F)} | set(EXTRA)
    selectors = hand_selectors()
    for path in website_files():
        if path.suffix == '.html':
            parser = VoiceText(selectors)
            parser.feed(website_text(path))
            parser.close()
            chars |= parser.chars
        elif path.name in VOICE_SCRIPTS and path.parent == WEBSITE:
            chars |= set(website_text(path))
    return {char for char in chars if ord(char) >= 0x20}


def unicode_range(chars):
    spans = []
    for code in sorted(ord(char) for char in chars):
        if spans and code == spans[-1][1] + 1:
            spans[-1][1] = code
        else:
            spans.append([code, code])
    items = [f'U+{first:X}' if first == last else f'U+{first:X}-{last:X}' for first, last in spans]
    lines = ['']
    for item in items:
        if len(lines[-1]) + len(item) + 2 > 104:
            lines.append('')
        lines[-1] += (', ' if lines[-1] else '') + item
    return ',\n    '.join(lines)


def font_face(family, file_name, weight, chars=None):
    return '\n'.join([
        '@font-face {',
        f'  font-family: "{family}";',
        f'  src: url("./assets/fonts/{file_name}") format("woff2");',
        f'  font-weight: {weight};',
        '  font-display: swap;',
        *([] if chars is None else [f'  unicode-range:\n    {unicode_range(chars)};']),
        '}',
    ])


def checked_source(path, expected, name):
    digest = hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()
    if digest != expected:
        raise SystemExit(f'{path} is not {name} (sha256 {digest}).')
    return path


def build_reading_font(source, chars, target):
    font = TTFont(source)
    cmap = font.getBestCmap()
    covered = sorted(char for char in chars if ord(char) in cmap)
    options = subset.Options()
    # The copyright notice, the names, the version, and the licence text and address.
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14, 16, 17, 25]
    options.notdef_outline = True
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=[ord(char) for char in covered])
    subsetter.subset(font)
    font = instancer.instantiateVariableFont(font, {'wght': READING_WEIGHTS})
    font.flavor = 'woff2'
    font.save(target)
    print(f'Wrote {target.relative_to(ROOT)} ({target.stat().st_size // 1024} KB, {len(covered)} characters).')


def build_font(source, chars, target):
    font = TTFont(source)
    cmap = font.getBestCmap()
    covered = sorted(char for char in chars if ord(char) in cmap)
    options = subset.Options()
    options.flavor = 'woff2'
    options.layout_features = ['*']
    options.name_IDs = ['*']
    options.notdef_outline = True
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=[ord(char) for char in covered])
    subsetter.subset(font)
    for record in font['name'].names:
        if record.nameID in (1, 4, 16, 21):
            record.string = 'Xiaoji Hand'
        elif record.nameID == 6:
            record.string = 'XiaojiHand-Thin'
        elif record.nameID == 3:
            record.string = 'XiaojiHand-Thin-website-subset'
    font.flavor = 'woff2'
    font.save(target)
    print(f'Wrote {target.relative_to(ROOT)} ({target.stat().st_size // 1024} KB, {len(covered)} characters).')


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--source', required=True, help='ChenYuluoyan-2.0-Thin.ttf')
    parser.add_argument('--reading-source', required=True, help='ChironGoRoundTC[wght].ttf')
    args = parser.parse_args()
    checked_source(args.source, SOURCE_SHA256, 'ChenYuluoyan 2.0 Thin')
    checked_source(args.reading_source, READING_SHA256, 'Chiron GoRound TC 1.002 (variable)')
    styles = STYLES_PATH.read_text(encoding='utf-8')
    if not FONT_BLOCK.search(styles):
        raise SystemExit('website/styles.css has no generated:site-font block to write the @font-face rules into.')
    # Every character the build considered, the ones a source font lacks included (those show in the next font).
    considered = website_characters()
    voice = voice_characters() & considered
    more = considered - voice
    build_reading_font(args.reading_source, considered, READING_FONT)
    build_font(args.source, voice, VOICE_FONT)
    build_font(args.source, more, MORE_FONT)
    CHARS_PATH.write_text(''.join(sorted(considered)), encoding='utf-8')
    VOICE_PATH.write_text(''.join(sorted(voice)), encoding='utf-8')
    block = '\n'.join([
        '/* generated:site-font:start */',
        font_face('Chiron GoRound TC', READING_FONT.name, ' '.join(str(weight) for weight in READING_WEIGHTS)),
        font_face('Xiaoji Hand', VOICE_FONT.name, '100 900', voice),
        font_face('Xiaoji Hand', MORE_FONT.name, '100 900', more),
        '/* generated:site-font:end */',
    ])
    STYLES_PATH.write_text(FONT_BLOCK.sub(lambda match: block, styles), encoding='utf-8')
    print(f'Wrote the @font-face rules into {STYLES_PATH.relative_to(ROOT)} ({len(voice)} + {len(more)} characters).')


if __name__ == '__main__':
    main()
