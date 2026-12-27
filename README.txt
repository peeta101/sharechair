Share Chair - เวอร์ชันมือถือ (ไม่ต้องใช้คอม)

ผู้ชมเปิดหน้าเว็บนี้ในมือถือ ถ่ายรูปกระดาษเทมเพลต มือถืออ่านภาพวาดและสร้างเก้าอี้ 3D เอง
รูปไม่ถูกส่งออกจากมือถือ ใช้กระดาษเทมเพลตชุดเดียวกับเวอร์ชันคอม (ไม้ 7 ชนิด + แผ่นขาว + แผ่นสี 8 สี)

ฝากเว็บฟรีด้วย GitHub Pages
1. สมัคร github.com แล้วสร้าง repository ใหม่ (Public)
2. Add file > Upload files ลากไฟล์ทั้งหมดในโฟลเดอร์นี้ขึ้นไป (รวมโฟลเดอร์ fonts และ refs) แล้ว Commit
3. Settings > Pages > Source: Deploy from a branch > main / (root) > Save
4. รอ 1-2 นาที จะได้ลิงก์ https://<ชื่อ>.github.io/<repo>/  เอาลิงก์ไปทำ QR วางคู่กับกระดาษ

ลองบนคอมเครื่องเดียว: เปิดเทอร์มินัลในโฟลเดอร์นี้ แล้วพิมพ์  python -m http.server 8000
แล้วเปิด http://localhost:8000  (ดับเบิลคลิก index.html ตรงๆ จะใช้ไม่ได้)

ไฟล์
index.html  หน้าเว็บ        app.js    ขั้นตอนบนหน้าจอ
scan.js     ตัวอ่านภาพวาด (แปลงมาจาก tools/capture_warp.py + extract_pieces.py)
chair.js    สร้างเก้าอี้ 3D  worker.js ให้การอ่านภาพทำงานเบื้องหลัง
opencv.js   OpenCV 4 (ครั้งแรกโหลดราว 13 MB แล้วเบราว์เซอร์เก็บไว้)
refs/       ภาพกระดาษที่พิมพ์จริงแต่ละแบบ ใช้หักลายพิมพ์ออกจากรูปถ่าย
layout.json ตำแหน่งกรอบบนกระดาษ (คัดลอกจาก out/template_v3/template_layout.json)
