import json
import sys

from PIL import Image, ImageDraw, ImageFont

slides = []
for number, price in enumerate(json.load(sys.stdin), 1):
    slide = Image.new('RGB', (1200, 675), '#153747')
    draw = ImageDraw.Draw(slide)
    draw.rectangle((70, 110, 124, 120), fill='#9ce1c2')
    draw.text((70, 162), f'Proposal   /   {number:02}', font=ImageFont.truetype('LiberationSans-Regular.ttf', 42), fill='#9ce1c2')
    draw.text((70, 300), f'Project total    ${price}', font=ImageFont.truetype('LiberationSans-Regular.ttf', 78), fill='white')
    slides.append(slide)
slides[0].save('deck.pdf', save_all=True, append_images=slides[1:])
