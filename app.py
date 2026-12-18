"""Локален попис на противпожарни апарати со YOLO и ByteTrack."""
import csv
import time
import threading
import queue
import tkinter as tk
from tkinter import ttk, messagebox
from pathlib import Path
from datetime import datetime
from PIL import Image, ImageDraw, ImageFont, ImageTk

ROOT = Path(__file__).resolve().parent
MODEL = ROOT / "best.pt"
OUTPUT = ROOT / "inventory"
# Индекс 0 е првата камера. За USB камера 1.
CAMERA = 0
SIZE = 512
CONF = 0.75
# Кратка појава на објектот не е доволна за потврден попис.
MIN_HITS = 3


def stamp():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def table(path, rows):
    # Замени го стариот CSV само откако новиот е целосно запишан.
    temporary = path.with_suffix(".tmp")
    with temporary.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerows(rows)
    temporary.replace(path)


class Inventory:
    def __init__(self, folder, location, plan):
        self.folder, self.location, self.plan = folder, location, plan
        folder.mkdir(parents=True, exist_ok=False)
        self.start = stamp()
        self.clock = time.perf_counter()
        self.frames = 0
        self.pending = {}
        self.items = {}
        self.save("active")

    def save(self, status):
        # Еден ред за секој потврден ID. Сликите се посебни JPEG датотеки.
        table(self.folder / "detections.csv", [
            ["building", "floor", "corridor", "track_id", "confirmed_at", "confidence", "snapshot"],
            *[list(self.location) + [i, *row] for i, row in self.items.items()]])
        count = len(self.items)
        delta = "" if self.plan is None else count - self.plan
        elapsed = time.perf_counter() - self.clock
        table(self.folder / "inventory.csv", [
            ["building", "floor", "corridor", "start", "updated", "status", "unique_ids",
             "expected", "count_minus_expected", "frames", "mean_fps", "threshold", "min_hits", "snapshots"],
            [*self.location, self.start, stamp(), status, count, self.plan, delta, self.frames,
             round(self.frames / max(elapsed, .001), 2), CONF, MIN_HITS,
             " | ".join(row[2] for row in self.items.values())]])

    def process(self, image, detections):
        # Секој елемент содржи ID, доверба и четири координати во пиксели.
        # Користи го чистиот кадар за фотографиите пред да се нацртаат ознаките.
        self.frames += 1
        current = set()
        changed = False
        for ident, score, box in detections:
            if ident is None or ident in current:
                continue
            current.add(ident)
            if ident in self.items:
                continue
            self.pending[ident] = self.pending.get(ident, 0) + 1
            if self.pending[ident] >= MIN_HITS:
                name = f"ID_{ident:04d}.jpg"
                image.crop(box).save(self.folder / name, quality=94)
                self.items[ident] = (stamp(), round(score, 4), name)
                changed = True
        # Прекината серија на непотврден ID започнува од почеток.
        # Потврдените ID остануваат во items до крајот на обиколката.
        self.pending = {i: self.pending[i] for i in current if i not in self.items}
        if changed:
            self.save("active")


def boxes(result, width, height):
    # Понекогаш постои детекција без доделен ID. Таа е видлива,
    # но не може да се вклучи во пописот додека не добие ID.
    b = result.boxes
    if b is None:
        return []
    ids = b.id.int().cpu().tolist() if b.id is not None else [None] * len(b)
    rows = []
    for i, score, coords in zip(ids, b.conf.cpu().tolist(), b.xyxy.cpu().tolist()):
        x, y, r, s = map(round, coords)
        x, y, r, s = max(x, 0), max(y, 0), min(r, width), min(s, height)
        if r > x and s > y:
            rows.append((i, score, (x, y, r, s)))
    return rows


def font(size):
    for name in ("arial.ttf", "DejaVuSans.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default()


def overlay(frame, rows, book, fps, face):
    pen = ImageDraw.Draw(frame)
    for i, score, rect in rows:
        color = "#52ecc1" if i in book.items else "#ffca67"
        x, y = rect[:2]
        pen.rectangle(rect, outline=color, width=3)
        text = f"fire_extinguisher  ID {i if i is not None else '?'}  {score:.0%}"
        length = int(pen.textlength(text, font=face)) + 10
        left = max(0, min(x, frame.width - length))
        top = y - 25 if y >= 25 else y
        pen.rectangle((left, top, left + length, top + 24), fill=color)
        pen.text((left + 4, top + 2), text, fill="#102539", font=face)
    # Додај информативна лента под сликата за да не го покрие објектот.
    out = Image.new("RGB", (frame.width, frame.height + 58), "#102539")
    out.paste(frame)
    pen = ImageDraw.Draw(out)
    pen.text((12, frame.height + 4), " / ".join(book.location), font=face, fill="white")
    pen.text((12, frame.height + 30),
             f"Во кадар: {len(rows)}     Изброени: {len(book.items)}     FPS: {fps:.1f}",
             font=face, fill="#52ecc1")
    return out


class App:
    def __init__(self, win):
        self.win = win
        win.title("ПП апарати  •  Попис")
        win.geometry("1000x705")
        win.minsize(760, 520)
        self.stop = threading.Event()
        self.close_after = False
        self.busy = False
        # Камерата и YOLO работат во посебна нишка. Само главната нишка
        # смее да ги менува графичките контроли на Tkinter.
        self.messages = queue.Queue()
        self.latest = None
        header = tk.Frame(win, bg="#102539", padx=18, pady=13)
        header.pack(fill="x")
        tk.Label(header, text="Попис на противпожарни апарати", bg="#102539",
                 fg="white", font=("Segoe UI", 16, "bold")).pack(side="left")
        self.stats = tk.StringVar(value="Подготовка на камерата…")
        tk.Label(header, textvariable=self.stats, bg="#102539", fg="#69ebd1",
                 font=("Segoe UI", 11, "bold")).pack(side="right")
        bar = ttk.Frame(win, padding=12)
        bar.pack(fill="x")
        self.fields = []
        for col, label in enumerate(("Зграда", "Кат", "Ходник", "План (опционално)")):
            ttk.Label(bar, text=label).grid(row=0, column=col, sticky="w")
            entry = ttk.Entry(bar, width=15)
            entry.grid(row=1, column=col, sticky="ew", padx=(0, 10), ipady=4)
            bar.columnconfigure(col, weight=1)
            self.fields.append(entry)
        self.fields[0].focus_set()
        self.start = ttk.Button(bar, text="Почни попис", command=self.begin, state="disabled")
        self.start.grid(row=1, column=4, padx=4)
        self.end = ttk.Button(bar, text="Зачувај и стоп", command=self.finish, state="disabled")
        self.end.grid(row=1, column=5)
        self.status = tk.StringVar(value="Вчитување на моделот…")
        ttk.Label(win, textvariable=self.status, padding=10, wraplength=740).pack(side="bottom", fill="x")
        self.video = tk.Label(win, bg="#091826")
        self.video.pack(fill="both", expand=True)
        win.protocol("WM_DELETE_WINDOW", self.close)
        win.bind("<Escape>", lambda event: self.close())
        self.launch(None)
        win.after(35, self.refresh)

    def launch(self, job):
        self.job = job
        self.busy = True
        self.stop.clear()
        threading.Thread(target=self.worker, daemon=True).start()

    def begin(self):
        *location, plan = [field.get().strip() for field in self.fields]
        if not all(location) or (plan and (not plan.isdecimal() or len(plan) > 6)):
            return messagebox.showwarning("Попис", "Внеси зграда, кат и ходник. Планот е ненегативен цел број или празно поле.")
        folder = OUTPUT / datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        job = (folder, location, int(plan) if plan else None)
        for field in self.fields:
            field.configure(state="disabled")
        self.start.configure(state="disabled")
        self.end.configure(state="normal")
        self.status.set("Подготовка на пописот…")
        if self.busy:
            self.job = job
        else:
            self.launch(job)

    def finish(self):
        self.stop.set()
        self.end.configure(state="disabled")
        self.status.set("Затворање на камерата и зачувување…")

    def close(self):
        if self.busy:
            self.close_after = True
            self.finish()
        else:
            self.win.destroy()

    def worker(self):
        cap = book = None
        error = ""
        try:
            if not MODEL.is_file():
                raise FileNotFoundError("Стави го обучениот best.pt до app.py и стартувај повторно.")
            import cv2
            from ultralytics import YOLO
            model = YOLO(str(MODEL))
            if model.task != "detect" or len(model.names) != 1 or 0 not in model.names:
                raise ValueError("Потребен е YOLO Detect модел со една класа 0 за ПП апарат.")
            cap = cv2.VideoCapture(CAMERA)
            if not cap.isOpened():
                raise RuntimeError("Камерата не е достапна. Провери дозволи, други апликации и CAMERA.")
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            face = font(16)
            fps = 0
            first = True
            while not self.stop.is_set():
                tick = time.perf_counter()
                ok, raw = cap.read()
                if not ok:
                    raise RuntimeError("Прекинат е видеосигналот од камерата.")
                image = Image.fromarray(cv2.cvtColor(raw, cv2.COLOR_BGR2RGB))
                if first:
                    self.messages.put(("ready", str(model.names[0])))
                    first = False
                if self.job is None:
                    self.latest = (image, "Преглед во живо")
                    continue
                if book is None:
                    book = Inventory(*self.job)
                    self.messages.put(("status", "Попис во тек  •  Жолто = во проверка    Зелено = изброено"))
                # persist=True ја задржува состојбата на ByteTrack меѓу кадрите.
                # За следна локација се создава нов модел со чиста состојба.
                result = model.track(raw, persist=True, tracker="bytetrack.yaml",
                                     classes=[0], conf=CONF, imgsz=SIZE, device="cpu", verbose=False)[0]
                rows = boxes(result, *image.size)
                book.process(image, rows)
                rate = 1 / max(.0001, time.perf_counter() - tick)
                fps = rate if not fps else .85 * fps + .15 * rate
                self.latest = (overlay(image, rows, book, fps, face),
                               f"Во кадар {len(rows)}   •   Изброени {len(book.items)}   •   {fps:.1f} FPS")
        except Exception as exc:
            error = str(exc) or type(exc).__name__
        finally:
            if cap is not None:
                cap.release()
            if book is not None:
                try:
                    book.save("interrupted" if error else "complete")
                except OSError as exc:
                    error += f" Грешка при запишување: {exc}"
            self.messages.put(("done", (error, book)))

    def refresh(self):
        # Прикажи го најновиот кадар без да трупаш стари слики во меморијата.
        item = self.latest
        if item is not None and item is not getattr(self, "shown", None):
            self.shown = item
            image, text = item
            pic = image.copy()
            pic.thumbnail((max(1, self.video.winfo_width()), max(1, self.video.winfo_height())))
            self.photo = ImageTk.PhotoImage(pic)
            self.video.configure(image=self.photo)
            self.stats.set(text)
        while not self.messages.empty():
            kind, data = self.messages.get()
            if kind == "ready" and self.job is None and not self.close_after:
                self.start.configure(state="normal")
                self.status.set(f"Класа 0: {data}  •  Внеси локација и избери „Почни попис“. Прегледот не се снима.")
            elif kind == "status":
                self.status.set(data)
            elif kind == "done":
                self.busy = False
                error, book = data
                self.latest = None
                self.video.configure(image="")
                self.end.configure(state="disabled")
                self.start.configure(state="normal", text="Нов попис")
                for field in self.fields:
                    field.configure(state="normal")
                self.status.set(error or "Камерата е затворена.")
                self.stats.set("Запрено")
                if book is not None:
                    count = len(book.items)
                    summary = f"Изброени {count}"
                    if book.plan is not None:
                        summary += f"   •   План {book.plan}   •   Разлика {count-book.plan:+d}"
                    self.stats.set(summary)
                    self.status.set(f"Папка за пописот  •  {book.folder}")
                if error:
                    messagebox.showerror("Попис", error)
                if self.close_after:
                    self.win.destroy()
                    return
        self.win.after(35, self.refresh)


if __name__ == "__main__":
    window = tk.Tk()
    App(window)
    window.mainloop()
