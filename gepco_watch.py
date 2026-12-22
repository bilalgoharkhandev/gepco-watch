"""Watch GEPCO shutdown PDFs and alert when your area is listed."""
import hashlib, io, json, os, re, smtplib, sys
from email.message import EmailMessage
from pathlib import Path
from urllib.parse import urljoin

import fitz  # PyMuPDF
import pytesseract
import requests
from bs4 import BeautifulSoup
from PIL import Image

URL = "https://www.gepco.com.pk/shutdowns.aspx"
AREAS = [a.strip() for a in os.getenv("AREAS", "Model Town").split(",") if a.strip()]
NTFY_TOPIC = os.getenv("NTFY_TOPIC", "")
GMAIL_USER = os.getenv("GMAIL_USER", "")
GMAIL_APP_PASSWORD = os.getenv("GMAIL_APP_PASSWORD", "")
STATE = Path("seen.json")

session = requests.Session()
session.headers["User-Agent"] = "Mozilla/5.0"


def download(soup, row):
    """Return the PDF bytes for one table row (plain link or ASP.NET button)."""
    form = {i["name"]: i.get("value", "") for i in soup.select("input[type=hidden][name]")}
    for a in row.find_all("a", href=True):
        postback = re.search(r"__doPostBack\('([^']*)','([^']*)'", a["href"])
        if postback:
            form["__EVENTTARGET"], form["__EVENTARGUMENT"] = postback.groups()
            r = session.post(URL, data=form, timeout=60)
        elif not a["href"].startswith(("#", "javascript")):
            r = session.get(urljoin(URL, a["href"]), timeout=60)
        else:
            continue
        if r.content.startswith(b"%PDF"):
            return r.content
    for b in row.select("input[type=image][name], input[type=submit][name]"):
        data = dict(form)
        if b["type"] == "image":
            data[b["name"] + ".x"] = data[b["name"] + ".y"] = "1"
        else:
            data[b["name"]] = b.get("value", "")
        r = session.post(URL, data=data, timeout=60)
        if r.content.startswith(b"%PDF"):
            return r.content
    return None


def read_pdf(content):
    """Extract text page by page, using OCR for scanned pages."""
    pages = []
    for page in fitz.open(stream=content, filetype="pdf"):
        text = page.get_text()
        if len(text.strip()) < 50:
            png = page.get_pixmap(dpi=250).tobytes("png")
            text = pytesseract.image_to_string(Image.open(io.BytesIO(png)))
        pages.append(text)
    return pages


def squash(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def notify(title, message):
    if not (NTFY_TOPIC or GMAIL_USER):
        sys.exit("Set NTFY_TOPIC or GMAIL_USER first.")
    if NTFY_TOPIC:
        requests.post(f"https://ntfy.sh/{NTFY_TOPIC}", data=message.encode(),
                      headers={"Title": title, "Priority": "high", "Click": URL},
                      timeout=30).raise_for_status()
    if GMAIL_USER:
        mail = EmailMessage()
        mail["Subject"], mail["From"], mail["To"] = title, GMAIL_USER, GMAIL_USER
        mail.set_content(f"{message}\n\n{URL}")
        with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=30) as smtp:
            smtp.login(GMAIL_USER, GMAIL_APP_PASSWORD)
            smtp.send_message(mail)


def main():
    seen = json.loads(STATE.read_text()) if STATE.exists() else []
    response = session.get(URL, timeout=60)
    response.raise_for_status()
    soup = BeautifulSoup(response.text, "html.parser")
    rows = [r for r in soup.find_all("tr") if "shutdown" in r.get_text().lower()
            and re.search(r"\d{2}/\d{2}/\d{4}", r.get_text())]
    if not rows:
        print("No shutdown rows on the page right now.")

    failed = False
    for row in rows:
        title = row.find("td").get_text(" ", strip=True)
        content = download(soup, row)
        if content is None:
            print("Could not download:", title)
            failed = True
            continue
        key = hashlib.sha256(content).hexdigest() + "|" + ",".join(AREAS)
        if key in seen:
            continue
        hits = []
        for number, text in enumerate(read_pdf(content), 1):
            for area in AREAS:
                if squash(area) in squash(text):
                    line = next((l.strip() for l in text.splitlines()
                                 if squash(area) in squash(l)), "")
                    hits.append(f"{area} (page {number}): {line}")
        if hits:
            notify("GEPCO shutdown in your area", title + "\n" + "\n".join(hits))
        print(title, "->", hits or "area not found")
        seen.append(key)
        STATE.write_text(json.dumps(seen[-100:]))
    if not STATE.exists():
        STATE.write_text("[]")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
