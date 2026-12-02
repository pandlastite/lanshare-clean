from PIL import Image, ImageDraw, ImageFont
import os

OUT = os.path.join(os.path.dirname(__file__), 'build')
os.makedirs(OUT, exist_ok=True)
S = 512
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# 圆角背景
d.rounded_rectangle([16, 16, S-16, S-16], radius=96, fill=(30, 41, 59, 255))
# 云朵
d.ellipse([120, 130, 300, 290], fill=(226, 232, 240, 255))
d.ellipse([230, 110, 390, 270], fill=(226, 232, 240, 255))
d.rounded_rectangle([110, 200, 400, 300], radius=50, fill=(226, 232, 240, 255))
# 上下箭头（双向传输）
d.polygon([(205, 250), (256, 200), (307, 250), (280, 250), (280, 330), (232, 330), (232, 250)], fill=(71, 85, 105, 255))
# 底部小圆点
d.ellipse([200, 360, 312, 372], fill=(148, 163, 184, 255))

img.save(os.path.join(OUT, 'icon.png'))
# 生成多尺寸 ico
sizes = [(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)]
img.save(os.path.join(OUT, 'icon.ico'), sizes=sizes)
print('icon generated:', os.path.join(OUT, 'icon.ico'))
