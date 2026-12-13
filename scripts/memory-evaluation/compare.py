import argparse
import json
import subprocess
import tempfile
import time
from collections import defaultdict
from importlib.metadata import version
from pathlib import Path

import numpy as np
import onnxruntime as ort
from qdrant_edge import (
    Bm25Params,
    Distance,
    EdgeConfig,
    EdgeShard,
    EdgeVectorParams,
    Point,
    Query,
    QueryRequest,
    TextIndexParams,
    TextQuery,
    UpdateOperation,
)
from tokenizers import Tokenizer

parser = argparse.ArgumentParser()
parser.add_argument("--model", type=Path, required=True)
parser.add_argument("--tokenizer", type=Path, required=True)
parser.add_argument("--dense-floor", type=float, default=0.43)
args = parser.parse_args()
lex = json.loads(
    subprocess.check_output(
        ["node", str(Path(__file__).with_name("sqlite.mjs"))], encoding="utf-8"
    )
)
docs = lex["docs"]
tokenizer = Tokenizer.from_file(str(args.tokenizer))
tokenizer.enable_truncation(max_length=256)
tokenizer.enable_padding()
opts = ort.SessionOptions()
opts.intra_op_num_threads = 2
start = time.perf_counter()
model = ort.InferenceSession(
    str(args.model), sess_options=opts, providers=["CPUExecutionProvider"]
)
load = 1000 * (time.perf_counter() - start)
inputs = [i.name for i in model.get_inputs()]


def embed(rows):
    enc = tokenizer.encode_batch(rows)
    matrices = {
        "input_ids": np.array([x.ids for x in enc], dtype=np.int64),
        "attention_mask": np.array([x.attention_mask for x in enc], dtype=np.int64),
        "token_type_ids": np.array([x.type_ids for x in enc], dtype=np.int64),
    }
    output = model.run(None, {name: matrices[name] for name in inputs})[0]
    v = output[:, 0] if output.ndim == 3 else output
    return v / np.linalg.norm(v, axis=1)[:, None]


start = time.perf_counter()
vectors = embed([row["text"] for row in docs])
embed_docs = 1000 * (time.perf_counter() - start)
scratch = tempfile.TemporaryDirectory(prefix="workpai-edge-eval-")
start = time.perf_counter()
shard = EdgeShard.create(
    scratch.name,
    EdgeConfig(
        vectors={
            "embedding": EdgeVectorParams(
                size=vectors.shape[1], distance=Distance.Cosine
            )
        }
    ),
)
shard.update(UpdateOperation.create_field_index("text", TextIndexParams(scoring=True)))
shard.update(
    UpdateOperation.upsert_points(
        [
            Point(
                i, {"embedding": vec.tolist()}, {"key": row["id"], "text": row["terms"]}
            )
            for i, (row, vec) in enumerate(zip(docs, vectors), 1)
        ]
    )
)
edge_index = 1000 * (time.perf_counter() - start)


def edge(shard, query):
    return shard.query(QueryRequest(query=query, limit=12, with_payload=True))


def fuse(lexical, dense, exact):
    ranks = defaultdict(float)
    for results in (lexical, dense):
        for n, key in enumerate(results, 1):
            ranks[key] += 1 / (60 + n)
    ordered = sorted(ranks, key=lambda key: (-ranks[key], key))
    return list(dict.fromkeys([*(lexical[:1] if exact else []), *ordered]))


def percentile(rows, value):
    return round(float(np.percentile(rows, value)), 3)


samples = defaultdict(list)
differences = 0
for row in lex["rankings"]:
    query = row["query"]
    start = time.perf_counter()
    v = embed(["为这个句子生成表示以用于检索相关文章：" + query])[0]
    samples["embedding"].append(1000 * (time.perf_counter() - start))
    start = time.perf_counter()
    sim = vectors @ v
    ranking = [
        docs[i]["id"] for i in np.argsort(-sim)[:12] if sim[i] >= args.dense_floor
    ]
    samples["dense_exact"].append(1000 * (time.perf_counter() - start))
    start = time.perf_counter()
    hits = edge(shard, Query.Nearest(v.tolist(), using="embedding"))
    ranked = [h.payload["key"] for h in hits if h.score >= args.dense_floor]
    samples["edge_dense"].append(1000 * (time.perf_counter() - start))
    differences += int(ranked[:3] != ranking[:3])
    start = time.perf_counter()
    sparse = edge(shard, TextQuery("text", row["terms"], scoring=Bm25Params(k=1.5, b=0.5)))
    text_hits = [h.payload["key"] for h in sparse]
    samples["edge_bm25"].append(1000 * (time.perf_counter() - start))
    exact_match = any(query.casefold() in doc["text"].casefold() for doc in docs)
    row.update(
        dense=ranking,
        denseBest=round(float(max(sim)), 4),
        edgeBm25=text_hits,
        sqliteHybrid=fuse(row["lexical"], ranking, exact_match),
        edgeHybrid=fuse(text_hits, ranked, exact_match),
    )
metrics = {}
for kind in ("exact", "paraphrase", "context", "absent"):
    group = [x for x in lex["rankings"] if x["kind"] == kind]
    metrics[kind] = {"n": len(group)}
    for branch in ("lexical", "dense", "sqliteHybrid", "edgeBm25", "edgeHybrid"):
        if kind == "absent":
            metrics[kind][branch] = sum(not row[branch] for row in group)
            continue
        orders = [
            next(
                (k for k, key in enumerate(row[branch], 1) if key in row["truth"]), None
            )
            for row in group
        ]
        metrics[kind][branch] = {
            "hit1": sum(k == 1 for k in orders),
            "hit3": sum(1 <= k <= 3 for k in orders if k is not None),
        }
result = {
    "metrics": metrics,
    "startupMs": round(load, 2),
    "embedCorpusMs": round(embed_docs, 2),
    "edgeIndexMs": round(edge_index, 2),
    "sqliteIndexMs": round(lex["indexMs"], 2),
    "sqliteP50": round(lex["p50"], 3),
    "sqliteP95": round(lex["p95"], 3),
    "denseRankDifferences": differences,
    "times": {
        key: {"p50": percentile(value, 50), "p95": percentile(value, 95)}
        for key, value in samples.items()
    },
    "modelBytes": args.model.stat().st_size,
    "denseFloor": args.dense_floor,
    "edgeVersion": version("qdrant-edge-py"),
    "rows": lex["rankings"],
}
del shard
scratch.cleanup()
print(json.dumps(result, ensure_ascii=True, indent=2))
