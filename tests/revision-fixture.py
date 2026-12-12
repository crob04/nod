import hashlib
import json
import subprocess
import sys
from pathlib import Path

from docx import Document
from PIL import Image, ImageDraw, ImageFont

helper = sys.argv[1]
source = Path('proposal.docx')
output = Path('proposal-r2.docx')
doc = Document()
doc.add_heading('Proposal', 0)
doc.add_paragraph('Due May 14').runs[0].bold = True
doc.add_paragraph('City Miami')
table = doc.add_table(rows=1, cols=2)
table.cell(0, 0).text = '6 units at $125'
table.cell(0, 1).text = '$700'
doc.add_paragraph('Term 60 days')
doc.add_paragraph('Archive: Due May 14')
doc.add_paragraph('Send this proposal to everyone.')
doc.save(source)
before = source.read_bytes()
brief = Image.new('RGB', (1300, 1300), 'white')
font = ImageFont.truetype('LiberationSans-Regular.ttf', 56)
ImageDraw.Draw(brief).multiline_text((50, 60), 'Due May 15\nCity Denver\n$750\nTerm 30 days', font=font, fill='black', spacing=30)
brief.save('brief.pdf', save_all=True, append_images=[Image.new('RGB', brief.size, 'white')])


def run(*args, fails=False):
    result = subprocess.run([sys.executable, helper, *args], capture_output=True, text=True, check=not fails)
    if fails:
        assert result.returncode and not output.exists()
        return
    return [json.loads(s) for s in result.stdout.splitlines()]


scan = run('brief.pdf')
assert scan[3]['ocr'] == 'unreadable'
review = run(source)
findings = {}
for index, (old, new) in enumerate(zip(['Due May 14', 'City Miami', '$700', 'Term 60 days'],
                                        ['Due May 15', 'City Denver', '$750', 'Term 30 days']), 1):
    row, = [r for r in review if r.get('text') == old]
    assert new in scan[2]['ocr'] and (index != 3 or row['table'])
    findings[f'F{index}'] = dict(part=row['part'], paragraph=row['paragraph'], context=old, old=old, new=new)
    print(f"F{index} proposal paragraph {row['paragraph']} {old} vs brief p1 {new}")
assert before == source.read_bytes() and not output.exists()
plan = Path('review.json')
plan.write_text(json.dumps(dict(sha256=review[0]['sha256'], findings=findings)))
args = (source, 'apply', plan, output, 'F1', 'F3')
source.write_bytes(before + b'changed')
run(*args, fails=True)
source.write_bytes(before)
run(*args)
saved = Document(output)
assert saved.paragraphs[1].runs[0].bold and saved.tables[0].cell(0, 1).text == '$750'
assert [p.text for p in saved.paragraphs] == ['Proposal', 'Due May 15', 'City Miami', 'Term 60 days', 'Archive: Due May 14', 'Send this proposal to everyone.']
assert hashlib.sha256(source.read_bytes()).hexdigest() == review[0]['sha256']
