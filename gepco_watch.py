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
AREAS = [a.strip() for a in (os.getenv("AREAS") or "Model Town").split(",") if a.strip()]
GMAIL_USER = os.getenv("GMAIL_USER", "").strip()
GMAIL_APP_PASSWORD = os.getenv("GMAIL_APP_PASSWORD", "").strip()
STATE = Path("seen.json")

session = requests.Session()
session.headers["User-Agent"] = "Mozilla/5.0"


def download(soup, row):
    """Return the PDF bytes for one table row (plain link or ASP.NET button)."""
    form = {i["name"]: i.get("value", "") for i in soup.select("input[type=hidden][name]")}
    headers = {"Referer": URL}
    for a in row.find_all("a", href=True):
        postback = re.search(r"__doPostBack\('([^']*)','([^']*)'", a["href"])
        if postback:
            data = dict(form)
            data["__EVENTTARGET"], data["__EVENTARGUMENT"] = postback.groups()
            r = session.post(URL, data=data, headers=headers, timeout=60)
        elif not a["href"].startswith(("#", "javascript")):
            r = session.get(urljoin(URL, a["href"]), headers=headers, timeout=60)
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
        r = session.post(URL, data=data, headers=headers, timeout=60)
        if r.content.startswith(b"%PDF"):
            return r.content
    return None


def read_pdf(content):
    """Extract text page by page, using OCR for scanned pages."""
    pages = []
    ocr_pages = []
    with fitz.open(stream=content, filetype="pdf") as doc:
        for index, page in enumerate(doc, 1):
            text = page.get_text()
            if len(text.strip()) < 50:
                png = page.get_pixmap(dpi=250).tobytes("png")
                text = pytesseract.image_to_string(Image.open(io.BytesIO(png)))
                ocr_pages.append(index)
            pages.append(text)
    return pages, ocr_pages


def squash(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def notify(title, message):
    if not GMAIL_USER or not GMAIL_APP_PASSWORD:
        sys.exit("Set GMAIL_USER and GMAIL_APP_PASSWORD secrets first.")
    mail = EmailMessage()
    mail["Subject"], mail["From"], mail["To"] = title, GMAIL_USER, GMAIL_USER
    mail.set_content(f"{message}\n\n{URL}")
    with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=30) as smtp:
        smtp.login(GMAIL_USER, GMAIL_APP_PASSWORD)
        smtp.send_message(mail)
    print(f"Email alert sent to {GMAIL_USER}.", flush=True)


def main():
    seen = json.loads(STATE.read_text()) if STATE.exists() else []
    if not AREAS:
        sys.exit("AREAS is empty. Set the AREAS secret (comma-separated area names).")
    print(f"Checking {URL} for areas: {', '.join(AREAS)}", flush=True)
    try:
        response = session.get(URL, timeout=60)
        response.raise_for_status()
    except requests.exceptions.RequestException as error:
        print(
            f"GEPCO site is unavailable ({error}); skipping notifications. "
            "Will retry on the next scheduled run.",
            flush=True,
        )
        return
    soup = BeautifulSoup(response.text, "html.parser")
    rows = [r for r in soup.find_all("tr") if "shutdown" in r.get_text().lower()
            and re.search(r"\d{2}/\d{2}/\d{4}", r.get_text())]
    if not rows:
        print("No shutdown rows on the page right now.", flush=True)
    else:
        print(f"Found {len(rows)} shutdown row(s).", flush=True)

    failed = False
    for row in rows:
        title = row.find("td").get_text(" ", strip=True)
        content = download(soup, row)
        if content is None:
            print("Could not download:", title, flush=True)
            failed = True
            continue
        print(f"Downloaded PDF for '{title}' ({len(content)} bytes).", flush=True)
        key = hashlib.sha256(content).hexdigest() + "|" + ",".join(AREAS)
        if key in seen:
            print(f"Already processed: '{title}'.", flush=True)
            continue
        pages, ocr_pages = read_pdf(content)
        total_chars = sum(len(p.strip()) for p in pages)
        ocr_note = f", OCR used on page(s) {ocr_pages}" if ocr_pages else ""
        print(f"Read {len(pages)} page(s), {total_chars} chars{ocr_note}.", flush=True)
        hits = []
        for number, text in enumerate(pages, 1):
            squashed_text = squash(text)
            for area in AREAS:
                squashed_area = squash(area)
                if squashed_area and squashed_area in squashed_text:
                    line = next((l.strip() for l in text.splitlines()
                                 if squashed_area in squash(l)), "")
                    if not line:
                        line = re.sub(r"\s+", " ", text).strip()[:200]
                    hits.append(f"{area} (page {number}): {line}")
        if hits:
            notify("GEPCO shutdown in your area", title + "\n" + "\n".join(hits))
        print(title, "->", hits or "area not found", flush=True)
        seen.append(key)
        STATE.write_text(json.dumps(seen[-100:]))
    if not STATE.exists():
        STATE.write_text("[]")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
