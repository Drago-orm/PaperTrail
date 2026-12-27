"""Layout and text helpers shared by PDF indexing, metadata and search."""
import re

import pdfplumber
from pdfplumber.utils import cluster_objects


def join_lines(lines):
    text = ''
    for line in lines:
        if text.endswith('-') and line[:1].islower():
            text = text[:-1] + line
        elif re.search(r'[\u3400-\u9fff，。；：]$', text) or re.match(r'[\u3400-\u9fff，。；：]', line):
            text += line
        else:
            text += ' ' + line
    return text.strip()


def restore_spaces(stream, excerpts):
    """Repair old search excerpts only when every non-space character matches the PDF."""
    pages = {row['physical_page'] for row in excerpts if re.search(r'[a-zA-Z]{30}', row['text'])}
    if not pages:
        return
    with pdfplumber.open(stream, pages=list(pages)) as pdf:
        for page in pdf.pages:
            lines, _, _ = ordered_lines(page, page.extract_words(x_tolerance=1.5))
            text = join_lines(line for line, _ in lines)
            offsets = [i for i, ch in enumerate(text) if ch != ' ']
            compact = text.replace(' ', '')
            for row in excerpts:
                if row['physical_page'] == page.page_number:
                    quote = row['text'].replace(' ', '')
                    start = compact.find(quote)
                    if start >= 0:
                        row['text'] = text[offsets[start]:offsets[start + len(quote) - 1] + 1]


def ordered_lines(page, words):
    rows = [sorted(row, key=lambda word: word['x0']) for row in cluster_objects(words, 'top', 3)]
    if not rows:
        return [], False, 0

    tops = [min(word['top'] for word in row) for row in rows]
    min_gap = max(8, page.width * .013)
    gaps = [[(left['x1'], right['x0']) for left, right in zip(row, row[1:])
             if right['x0'] - left['x1'] >= min_gap] for row in rows]
    best = None
    # One gutter must recur across at least three rows. Separate sections with a large vertical gap.
    for x in range(round(page.width * .38), round(page.width * .62) + 1, 2):
        bands = []
        anchors = []
        for index, row_gaps in enumerate(gaps):
            if not any(left <= x <= right for left, right in row_gaps):
                continue
            if anchors and tops[index] - tops[anchors[-1]] > 132:
                if len(anchors) >= 3:
                    bands.append(anchors)
                anchors = []
            anchors.append(index)
        if len(anchors) >= 3:
            bands.append(anchors)
        if not bands:
            continue
        crossings = sum(any(word['x0'] < x < word['x1'] for word in rows[i])
                        for band in bands for i in range(band[0], band[-1] + 1))
        score = (sum(map(len, bands)), -crossings, -abs(x - page.width / 2))
        if best is None or score > best[0]:
            best = score, x, bands

    def line(row):
        return (' '.join(word['text'] for word in row),
                (row[0]['x0'], min(word['top'] for word in row),
                 max(word['x1'] for word in row), max(word['bottom'] for word in row)))

    def ambiguous(index):
        return any(left <= page.width * .62 and right >= page.width * .38
                   and right - left > page.width * .10 for left, right in gaps[index])

    lines, skipped = [], 0

    def append_full(start, stop):
        nonlocal skipped
        for index in range(start, stop):
            if ambiguous(index):
                skipped += 1
            else:
                lines.append(line(rows[index]))

    if best is None:
        append_full(0, len(rows))
        return lines, False, skipped

    _, gutter, bands = best

    def one_side(index):
        return all(word['x1'] <= gutter for word in rows[index]) or rows[index][0]['x0'] >= gutter

    cursor = 0
    for band in bands:
        start, end = band[0], band[-1]
        while start > cursor and tops[start] - tops[start - 1] < 26 and one_side(start - 1):
            start -= 1
        while end + 1 < len(rows) and tops[end + 1] - tops[end] < 26 and one_side(end + 1):
            end += 1
        append_full(cursor, start)
        left_lines, right_lines = [], []
        for index in range(start, end + 1):
            row = rows[index]
            if any(word['x0'] < gutter < word['x1'] for word in row) or (
                not one_side(index) and not any(left <= gutter <= right for left, right in gaps[index])
            ) or any(
                right - left > page.width * .10 and not left <= gutter <= right for left, right in gaps[index]
            ):
                skipped += 1
                continue
            left, right = [w for w in row if w['x1'] <= gutter], [w for w in row if w['x0'] >= gutter]
            if left:
                left_lines.append(line(left))
            if right:
                right_lines.append(line(right))
        lines.extend(left_lines)
        lines.extend(right_lines)
        cursor = end + 1
    append_full(cursor, len(rows))
    return lines, True, skipped
