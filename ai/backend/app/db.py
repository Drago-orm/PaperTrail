import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator
from uuid import uuid4

from app.schemas import Note, Paper, Run


SCHEMA_V1 = (
    """CREATE TABLE papers (
        id TEXT NOT NULL PRIMARY KEY, title TEXT NOT NULL, abstract TEXT NOT NULL,
        authors TEXT NOT NULL CHECK(json_valid(authors) AND json_type(authors)='array'),
        keywords TEXT NOT NULL CHECK(json_valid(keywords) AND json_type(keywords)='array'),
        tags TEXT NOT NULL CHECK(json_valid(tags) AND json_type(tags)='array'),
        tasks TEXT NOT NULL CHECK(json_valid(tasks) AND json_type(tasks)='array'),
        methods TEXT NOT NULL CHECK(json_valid(methods) AND json_type(methods)='array'),
        datasets TEXT NOT NULL CHECK(json_valid(datasets) AND json_type(datasets)='array'),
        reading_status TEXT NOT NULL CHECK(reading_status IN ('unread','reading','read')),
        created_at TEXT NOT NULL
    )""",
    """CREATE TABLE documents (
        id TEXT NOT NULL PRIMARY KEY, paper_id TEXT NOT NULL REFERENCES papers(id),
        version INTEGER NOT NULL CHECK(version>0),
        sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
        storage_path TEXT NOT NULL CHECK(storage_path='documents/' || id || '.pdf'),
        original_name TEXT NOT NULL,
        page_count INTEGER CHECK(page_count>0),
        parse_status TEXT NOT NULL CHECK(parse_status IN ('pending','parsed','failed')),
        parse_version TEXT, created_at TEXT NOT NULL,
        UNIQUE(paper_id,version), UNIQUE(id,paper_id)
    )""",
    "CREATE INDEX documents_sha256 ON documents(sha256)",
    """CREATE TABLE evidence_blocks (
        id TEXT NOT NULL PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id),
        physical_page INTEGER NOT NULL CHECK(physical_page>0), printed_page TEXT,
        section TEXT, paragraph_index INTEGER NOT NULL CHECK(paragraph_index>=0),
        text TEXT NOT NULL CHECK(length(text)>0),
        x0 REAL NOT NULL, top REAL NOT NULL, x1 REAL NOT NULL, bottom REAL NOT NULL,
        page_width REAL NOT NULL CHECK(page_width>0),
        page_height REAL NOT NULL CHECK(page_height>0),
        rotation INTEGER NOT NULL CHECK(rotation IN (0,90,180,270)),
        CHECK(0<=x0 AND x0<x1 AND x1<=page_width AND 0<=top AND top<bottom AND bottom<=page_height),
        UNIQUE(id,document_id)
    )""",
    "CREATE INDEX evidence_document_page ON evidence_blocks(document_id,physical_page)",
    """CREATE TABLE notes (
        id TEXT NOT NULL PRIMARY KEY, paper_id TEXT NOT NULL, document_id TEXT NOT NULL,
        version INTEGER NOT NULL CHECK(version>0),
        items_json TEXT NOT NULL CHECK(json_valid(items_json) AND json_type(items_json)='array'),
        writing_items_json TEXT NOT NULL CHECK(json_valid(writing_items_json) AND json_type(writing_items_json)='array'),
        is_user_edited INTEGER NOT NULL CHECK(is_user_edited IN (0,1)),
        parent_note_id TEXT, created_at TEXT NOT NULL,
        CHECK((version=1 AND parent_note_id IS NULL AND is_user_edited=0)
            OR (version>1 AND parent_note_id IS NOT NULL)),
        CHECK(parent_note_id IS NULL OR parent_note_id<>id),
        FOREIGN KEY(document_id,paper_id) REFERENCES documents(id,paper_id),
        FOREIGN KEY(parent_note_id,document_id,paper_id) REFERENCES notes(id,document_id,paper_id),
        UNIQUE(document_id,version), UNIQUE(id,document_id), UNIQUE(id,document_id,paper_id)
    )""",
    """CREATE TABLE ideas (
        id TEXT NOT NULL PRIMARY KEY, question TEXT NOT NULL CHECK(length(question)>0),
        hypothesis TEXT NOT NULL CHECK(length(hypothesis)>0), derivation TEXT NOT NULL,
        difference TEXT NOT NULL, minimum_experiment TEXT NOT NULL, resources TEXT NOT NULL,
        failure_conditions TEXT NOT NULL,
        novelty_checks TEXT NOT NULL CHECK(json_valid(novelty_checks) AND json_type(novelty_checks)='array'),
        status TEXT NOT NULL CHECK(status IN ('draft','confirmed','testing','archived')),
        created_at TEXT NOT NULL
    )""",
    """CREATE TABLE idea_sources (
        id TEXT NOT NULL PRIMARY KEY, idea_id TEXT NOT NULL REFERENCES ideas(id),
        paper_id TEXT NOT NULL, document_id TEXT NOT NULL, evidence_id TEXT, note_id TEXT,
        CHECK(evidence_id IS NOT NULL OR note_id IS NOT NULL),
        FOREIGN KEY(document_id,paper_id) REFERENCES documents(id,paper_id),
        FOREIGN KEY(evidence_id,document_id) REFERENCES evidence_blocks(id,document_id),
        FOREIGN KEY(note_id,document_id,paper_id) REFERENCES notes(id,document_id,paper_id)
    )""",
    """CREATE TABLE runs (
        id TEXT NOT NULL PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id),
        status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed')),
        model_name TEXT, prompt_version TEXT, parse_version TEXT,
        input_scope TEXT NOT NULL CHECK(json_valid(input_scope) AND json_type(input_scope)='object'),
        output TEXT CHECK(output IS NULL OR (json_valid(output) AND json_type(output)='object')),
        elapsed_ms INTEGER CHECK(elapsed_ms>=0), error TEXT, created_at TEXT NOT NULL
    )""",
    """CREATE TABLE run_steps (
        id TEXT NOT NULL PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
        role TEXT NOT NULL CHECK(role IN ('reading','writing','verification','idea')),
        attempt INTEGER NOT NULL CHECK(attempt>0),
        status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed')),
        output TEXT CHECK(output IS NULL OR (json_valid(output) AND json_type(output)='object')),
        elapsed_ms INTEGER CHECK(elapsed_ms>=0), error TEXT, UNIQUE(run_id,role,attempt)
    )""",
    """CREATE TABLE merge_events (
        id TEXT NOT NULL PRIMARY KEY, primary_paper_id TEXT NOT NULL REFERENCES papers(id),
        secondary_paper_id TEXT NOT NULL REFERENCES papers(id),
        before_snapshot TEXT NOT NULL CHECK(json_valid(before_snapshot) AND json_type(before_snapshot)='object'),
        changes TEXT NOT NULL CHECK(json_valid(changes) AND json_type(changes)='object'),
        status TEXT NOT NULL CHECK(status IN ('applied','reverted')),
        created_at TEXT NOT NULL, reverted_at TEXT,
        CHECK(primary_paper_id<>secondary_paper_id),
        CHECK((status='applied' AND reverted_at IS NULL) OR (status='reverted' AND reverted_at IS NOT NULL))
    )""",
)
MIGRATIONS = (SCHEMA_V1, (
    """CREATE TABLE parse_reports (
        document_id TEXT NOT NULL PRIMARY KEY REFERENCES documents(id),
        report_json TEXT NOT NULL CHECK(json_valid(report_json))
    )""",
), (
    "ALTER TABLE papers ADD COLUMN removed INTEGER NOT NULL DEFAULT 0 CHECK(removed IN (0,1))",
), (
    "ALTER TABLE notes ADD COLUMN source_mode TEXT NOT NULL DEFAULT 'unknown' CHECK(source_mode IN ('live','replay','unknown'))",
), (
    "ALTER TABLE notes ADD COLUMN verification_run_id TEXT REFERENCES runs(id)",
), (
    "ALTER TABLE ideas ADD COLUMN root_id TEXT REFERENCES ideas(id)",
    "UPDATE ideas SET root_id=id",
    "ALTER TABLE ideas ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK(version>0)",
    "ALTER TABLE ideas ADD COLUMN parent_idea_id TEXT REFERENCES ideas(id)",
    "ALTER TABLE ideas ADD COLUMN is_user_edited INTEGER NOT NULL DEFAULT 0 CHECK(is_user_edited IN (0,1))",
    "ALTER TABLE ideas ADD COLUMN generation_run_id TEXT REFERENCES runs(id)",
    "ALTER TABLE ideas ADD COLUMN experiment_json TEXT CHECK(experiment_json IS NULL OR json_valid(experiment_json))",
    "CREATE UNIQUE INDEX idea_root_version ON ideas(root_id,version)",
    "ALTER TABLE idea_sources ADD COLUMN item_id TEXT",
), (
    "ALTER TABLE papers ADD COLUMN doi TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE papers ADD COLUMN year INTEGER CHECK(year IS NULL OR year BETWEEN 1000 AND 9999)",
    "CREATE UNIQUE INDEX active_merge_secondary ON merge_events(secondary_paper_id) WHERE status='applied'",
    """CREATE TABLE paper_relations (
        left_id TEXT NOT NULL REFERENCES papers(id), right_id TEXT NOT NULL REFERENCES papers(id),
        kind TEXT NOT NULL CHECK(kind IN ('version','related','distinct')),
        created_at TEXT NOT NULL, PRIMARY KEY(left_id,right_id), CHECK(left_id<right_id)
    )""",
    """CREATE VIEW paper_owners AS SELECT p.id AS original_id,
        COALESCE(m.primary_paper_id,p.id) AS library_id FROM papers p LEFT JOIN merge_events m
        ON m.secondary_paper_id=p.id AND m.status='applied'""",
), (
    "ALTER TABLE papers ADD COLUMN identifiers TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(identifiers) AND json_type(identifiers)='object')",
), (
    """CREATE TABLE reading_days (
        read_on TEXT NOT NULL, paper_id TEXT NOT NULL REFERENCES papers(id),
        PRIMARY KEY(read_on, paper_id)
    ) WITHOUT ROWID""",
    # Keep original owners for reversible merges. Both the chart and date filter use the same projection.
    """CREATE VIEW library_readings AS
        SELECT DISTINCT r.read_on, o.library_id FROM reading_days r
        JOIN paper_owners o ON o.original_id=r.paper_id
        JOIN papers p ON p.id=o.library_id WHERE p.removed=0""",
), (
    "ALTER TABLE ideas ADD COLUMN innovation TEXT NOT NULL DEFAULT ''",
), (
    "ALTER TABLE reading_days ADD COLUMN seconds INTEGER NOT NULL DEFAULT 0 CHECK(seconds>=0)",
))

PAPER_ARRAYS = ('authors', 'keywords', 'tags', 'tasks', 'methods', 'datasets')
PAPER_JSON = (*PAPER_ARRAYS, 'identifiers')
PAPER_EDITABLE = ('title', 'abstract', *PAPER_ARRAYS, 'reading_status', 'doi', 'year', 'identifiers')


def paper_values(row):
    values = dict(row)
    values.pop('removed', None)
    for name in PAPER_JSON:
        values[name] = json.loads(values[name])
    return values


def update_metadata(connection, paper_id: str, values: dict):
    if not values or set(values) - set(PAPER_EDITABLE):
        raise ValueError('元数据字段无效')
    connection.execute('UPDATE papers SET '+','.join(f'{key}=?' for key in values)+' WHERE id=?',
                       [json.dumps(value, ensure_ascii=False) if key in PAPER_JSON else value for key, value in values.items()]+[paper_id])


def connect(path: Path) -> sqlite3.Connection:
    connection = sqlite3.connect(path, timeout=5, isolation_level=None)
    try:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.row_factory = sqlite3.Row
    except BaseException:
        connection.close()
        raise
    return connection


@contextmanager
def transaction(path: Path, *, write: bool = True) -> Iterator[sqlite3.Connection]:
    connection = connect(path)
    try:
        connection.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        yield connection
        connection.commit()
    except BaseException:
        connection.rollback()
        raise
    finally:
        connection.close()


def initialize(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with transaction(path) as connection:
        version = connection.execute("PRAGMA user_version").fetchone()[0]
        if not 0 <= version <= len(MIGRATIONS):
            raise RuntimeError(f"数据库版本 {version} 不受当前程序支持（0..{len(MIGRATIONS)}）")
        for index in range(version, len(MIGRATIONS)):
            for statement in MIGRATIONS[index]:
                connection.execute(statement)
            connection.execute(f"PRAGMA user_version={index + 1}")


def create_paper(db_path: Path, paper: Paper) -> Paper:
    with transaction(db_path) as connection:
        return insert_paper(connection, paper)


def insert_paper(connection: sqlite3.Connection, paper: Paper) -> Paper:
    paper = Paper.model_validate(paper.model_dump())
    connection.execute(
        """INSERT INTO papers
           (id,title,abstract,authors,keywords,tags,tasks,methods,datasets,reading_status,created_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
        (
            str(paper.id), paper.title, paper.abstract,
            *(json.dumps(getattr(paper, name), ensure_ascii=False) for name in PAPER_ARRAYS),
            paper.reading_status, paper.created_at.isoformat(),
        ),
    )
    if paper.doi or paper.year is not None or paper.identifiers:
        update_metadata(connection, str(paper.id), {'doi': paper.doi, 'year': paper.year, 'identifiers': paper.identifiers})
    return paper


def create_note(db_path: Path, note: Note) -> Note:
    with transaction(db_path) as connection:
        return insert_note(connection, note)


def insert_run(connection: sqlite3.Connection, run: Run, role: str) -> Run:
    connection.execute('''INSERT INTO runs
        (id,document_id,status,model_name,prompt_version,parse_version,input_scope,created_at)
        VALUES (?,?,?,?,?,?,?,?)''', (str(run.id), str(run.document_id), run.status, run.model_name,
        run.prompt_version, run.parse_version, json.dumps(run.input_scope), run.created_at.isoformat()))
    connection.execute('INSERT INTO run_steps(id,run_id,role,attempt,status) VALUES (?,?,?,?,?)',
                       (str(uuid4()), str(run.id), role, 1, 'pending'))
    return run


def insert_note(connection: sqlite3.Connection, note: Note) -> Note:
    note = Note.model_validate(note.model_dump())
    if note.verification_run_id is not None:
        run = connection.execute('SELECT document_id FROM runs WHERE id=?', (str(note.verification_run_id),)).fetchone()
        if run is None or run['document_id'] != str(note.document_id):
            raise ValueError('核查任务必须存在并属于当前文件版本')
    if note.parent_note_id is not None:
        parent = connection.execute(
            "SELECT version FROM notes WHERE id=? AND document_id=? AND paper_id=?",
            (str(note.parent_note_id), str(note.document_id), str(note.paper_id)),
        ).fetchone()
        if parent is None or parent["version"] + 1 != note.version:
            raise ValueError("父笔记快照必须属于同一文档且版本连续")
    evidence_ids = {
        str(evidence_id) for item in note.items + note.writing_items
        for evidence_id in item.evidence_ids
    }
    for evidence_id in evidence_ids:
        row = connection.execute(
            "SELECT document_id FROM evidence_blocks WHERE id=?", (evidence_id,)
        ).fetchone()
        if row is None or row["document_id"] != str(note.document_id):
            raise ValueError("笔记证据必须存在并属于当前文件版本")
    connection.execute(
        """INSERT INTO notes
           (id,paper_id,document_id,version,items_json,writing_items_json,is_user_edited,parent_note_id,created_at,source_mode,verification_run_id)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
        (
            str(note.id), str(note.paper_id), str(note.document_id), note.version,
            json.dumps([item.model_dump(mode="json") for item in note.items], ensure_ascii=False),
            json.dumps([item.model_dump(mode="json") for item in note.writing_items], ensure_ascii=False),
            int(note.is_user_edited), str(note.parent_note_id) if note.parent_note_id else None,
            note.created_at.isoformat(), note.source_mode, str(note.verification_run_id) if note.verification_run_id else None,
        ),
    )
    return note
