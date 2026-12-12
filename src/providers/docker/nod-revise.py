#!/opt/nod-artifacts/bin/python
import hashlib
import io
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from zipfile import ZipFile

from lxml import etree

W = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pages(source, start, stop):
    def run(*args):
        return subprocess.check_output(args, timeout=60).decode()

    count = int(re.search(r'Pages:\s+(\d+)', run('pdfinfo', source))[1])
    print(json.dumps({'pages': count}))
    for number in range(start, min(stop, count) + 1):
        bounds = ['-f', str(number), '-l', str(number)]
        text = run('pdftotext', *bounds, '-layout', source, '-').strip()
        scan = len(text) < 24 or '\ufffd' in text
        if scan:
            with tempfile.TemporaryDirectory() as directory:
                prefix = directory + '/scan'
                run('pdftoppm', *bounds, '-scale-to', '2600', '-singlefile', '-png', source, prefix)
                ocr = run('tesseract', prefix + '.png', 'stdout').strip()
        print(json.dumps({'page': number, 'text': text, 'ocr': ocr or 'unreadable' if scan else None}))


def document(data, start, stop, edits=None):
    with ZipFile(io.BytesIO(data)) as archive:
        names = archive.namelist()
        if len(set(names)) != len(names) or sum(i.file_size for i in archive.infolist()) > 200_000_000:
            raise ValueError('Duplicate or oversized package')
        parts = {name: archive.read(name) for name in names}
    changed = {}
    pending = dict(edits or {})
    for name, content in parts.items():
        if not re.fullmatch(r'word/(document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml', name):
            continue
        root = etree.fromstring(content, etree.XMLParser(resolve_entities=False, no_network=True))
        if root.getroottree().docinfo.doctype:
            raise ValueError('Unsupported document type declaration')
        paragraphs = list(root.iter(W + 'p'))
        if not edits:
            print(json.dumps({'part': name, 'paragraphs': len(paragraphs),
                              **{tag: len(list(root.iter(W + tag))) for tag in
                                 ('tbl', 'drawing', 'ins', 'del', 'hyperlink', 'commentRangeStart')}}))
        for index, paragraph in enumerate(paragraphs, 1):
            nodes = list(paragraph.iter(W + 't'))
            text = ''.join(node.text or '' for node in nodes)
            if not edits and start <= index <= stop:
                print(json.dumps({'part': name, 'paragraph': index, 'text': text,
                                  'table':
                                  next(paragraph.iterancestors(W + 'tc'), None) is not None,
                                  'deleted': [n.text for n in paragraph.iter(W + 'delText')]}))
            for key, edit in list(pending.items()):
                if (edit['part'], edit['paragraph']) != (name, index):
                    continue
                old, new = edit['old'], edit['new']
                if (not old or text != edit['context'] or text.count(old) != 1
                        or not isinstance(new, str) or any(c in new for c in '\t\r\n')
                        or any(next(paragraph.iter(W + t), None) is not None
                               for t in ('fldChar', 'instrText', 'txbxContent', 'tab', 'br'))):
                    raise ValueError(f'{key}: ambiguous, complex or changed target')
                hits = [n for n in nodes if old in (n.text or '')]
                if len(hits) != 1 or any(a.tag in (W+'ins', W+'del', W+'fldSimple')
                                         for a in hits[0].iterancestors()):
                    raise ValueError(f'{key}: split or tracked target needs manual inspection')
                node = hits[0]
                replacement = node.text.replace(old, new)
                if replacement.strip() != replacement and node.get('{http://www.w3.org/XML/1998/namespace}space') != 'preserve':
                    raise ValueError(f'{key}: whitespace would change')
                node.text = replacement
                pending.pop(key)
                changed[name] = root
                text = ''.join(n.text or '' for n in nodes)
    if not edits:
        return
    if pending:
        raise ValueError('Missing paragraph or part')
    for name, root in changed.items():
        parts[name] = etree.tostring(root, xml_declaration=True, encoding='UTF-8')
    result = io.BytesIO()
    with ZipFile(result, 'w', compression=8) as archive:
        for name, content in parts.items():
            archive.writestr(name, content)
    with ZipFile(result) as check:
        if check.namelist() != names or any(check.read(n) != parts[n] for n in names):
            raise ValueError('Package verification failed')
        for name in changed:
            etree.fromstring(check.read(name))
    return result.getvalue()


def main(source, *args):
    source = Path(source).resolve()
    data = source.read_bytes()
    revision = digest(data)
    print(json.dumps({'sha256': revision}))
    if args and args[0] == 'apply':
        _, plan, destination, *selected = args
        review = json.loads(Path(plan).read_text())
        if not selected or len(set(selected)) != len(selected) or review['sha256'] != revision:
            raise ValueError('Select unique findings from the unchanged source')
        result = document(data, 0, 0, {key: review['findings'][key] for key in selected})
        if digest(source.read_bytes()) != revision:
            raise ValueError('Source changed during revision')
        with open(destination, 'xb') as output:
            output.write(result)
        if Path(destination).read_bytes() != result:
            raise ValueError('Saved bytes differ')
        print(json.dumps({'applied': selected, 'sha256': digest(result)}))
        return
    start, stop = map(int, args or (1, 20))
    if not 1 <= start <= stop < start + 100:
        raise ValueError('Request 1 to 100 pages or paragraphs')
    if source.suffix.lower() == '.pdf':
        pages(source, start, stop)
    else:
        document(data, start, stop)


if __name__ == '__main__':
    main(*sys.argv[1:])
