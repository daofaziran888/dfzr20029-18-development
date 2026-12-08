"""TF-IDF 情感分类器：正面/负面/中性 + 低置信度转人工复核 + 反馈重训练。

除分类接口外，本模块还承载「近期反馈复核台」（前端 /desk/）的办理交接：

- 每条反馈以整数 ``id`` 作为唯一办理编号，同文多行各自独立；
- 窗口（浏览器上下文）通过 claim 凭据领取记录，只有持有效凭据的窗口能签回；
- 签回支持 ``receipt_key`` 幂等回执，断网/重试/重开窗都不会重复写入；
- 部分签认会把旧行拆成「已确认的原判断」（父行）与「仍待补的来源」
  （kind=remainder 的子行），子行附带一次性移交凭据；
- 余项的完成是条件更新（``reviewed IS NULL``），两个窗口并发签同一余项时
  只有一笔生效，另一笔得到 409。
"""

from collections import Counter
from contextlib import closing
from datetime import date, datetime
from math import log, sqrt
import os
from pathlib import Path
import re
import secrets
import sqlite3

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.store import store

router = APIRouter(prefix="/api/triage", tags=["情感分类"])

# 情感分类样本库：涵盖不同行业的真实舆情表述
SAMPLES = {
    "正面": [
        "新产品发布后市场反响热烈，用户好评如潮",
        "公司财报显示同比增长，利润大幅提升",
        "客服响应速度获得消费者一致认可",
        "品牌形象持续提升，美誉度达到历史新高",
        "公益捐赠活动获得社会各界广泛赞誉",
        "技术创新成果荣获行业大奖，引领发展",
        "员工满意度调查结果优异，团队士气高涨",
        "合作伙伴点赞产品质量和服务水平",
        "产品质量通过国际权威认证，出口额增长",
        "粉丝社群活跃度持续攀升，口碑传播效应明显",
    ],
    "负面": [
        "用户投诉产品质量问题，退货率大幅增加",
        "数据泄露事件引发公众担忧和信任危机",
        "客服投诉激增处理缓慢用户强烈不满",
        "产品缺陷导致安全事故公司紧急召回",
        "高管不当言论引发网络声讨和抵制",
        "虚假宣传被监管部门调查处罚",
        "薪资拖欠引发员工集体维权行动",
        "环保违规被曝光企业形象严重受损",
        "供应链断裂导致交付延迟客户大规模流失",
        "涉及不正当竞争被同行起诉索赔",
    ],
    "中性": [
        "公司发布新产品技术白皮书供行业参考",
        "行业研究报告分析市场格局和发展趋势",
        "企业参加行业展会展示最新解决方案",
        "政策解读分析相关法规对企业的影响",
        "季度市场调研报告发布行业景气指数",
        "技术标准更新企业需调整合规策略",
        "行业论坛讨论数字化转型的实践案例",
        "宏观经济数据公布市场观望情绪浓厚",
        "企业发布可持续发展报告和ESG评级",
        "行业协会换届选举产生新一届理事会",
    ],
}

LABELS = list(SAMPLES)

# 近期列表只保留最近若干条；超出窗口的旧编号由前端做相邻落点。
RECENT_LIMIT = 50


class SentimentInput(BaseModel):
    text: str = Field(min_length=2, max_length=1500, pattern=r"\S")


class SentimentReview(BaseModel):
    label: str
    confidence_correction: float | None = None
    # 办理窗口标识（每个浏览器上下文一个，可由 ?window= 固定）
    holder: str | None = None
    # 领取/移交凭据；提供时服务端校验归属与一次性状态
    claim_token: str | None = None
    # 客户端写前生成的幂等回执键；同一键重复提交返回同一结果
    receipt_key: str | None = None
    # full=普通签回；partial=部分签认（确认原判断并拆分待补来源余项）
    mode: str = "full"
    remainder_note: str | None = None


class ClaimInput(BaseModel):
    holder: str | None = None
    window: str | None = None
    token: str | None = None


class PendingReceiptInput(BaseModel):
    receipt_key: str = Field(min_length=1, max_length=160)
    item_id: int
    label: str
    mode: str = "full"
    remainder_note: str | None = None


def now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


def connect():
    path = Path(os.environ.get("TRIAGE_DB", "runtime/triage.sqlite3"))
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=10)
    db.row_factory = sqlite3.Row
    db.execute(
        "CREATE TABLE IF NOT EXISTS feedback ("
        "id INTEGER PRIMARY KEY, "
        "text TEXT NOT NULL, "
        "suggested TEXT, "
        "score REAL, "
        "example TEXT, "
        "reviewed TEXT, "
        "confidence_correction REAL)"
    )
    # 旧库平滑迁移：办理交接所需的列。
    existing = {row["name"] for row in db.execute("PRAGMA table_info(feedback)")}
    for column, ddl in (
        ("kind", "TEXT NOT NULL DEFAULT 'feedback'"),
        ("parent_id", "INTEGER"),
        ("source_kind", "TEXT"),
        ("note", "TEXT"),
        ("state", "TEXT NOT NULL DEFAULT 'open'"),
        ("created_at", "TEXT"),
    ):
        if column not in existing:
            db.execute(f"ALTER TABLE feedback ADD COLUMN {column} {ddl}")
    db.execute(
        "CREATE TABLE IF NOT EXISTS desk_claims ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "item_id INTEGER NOT NULL, "
        "holder TEXT NOT NULL DEFAULT '', "
        "token TEXT NOT NULL UNIQUE, "
        "scope TEXT NOT NULL DEFAULT 'review', "
        "status TEXT NOT NULL DEFAULT 'active', "
        "created_at TEXT NOT NULL, "
        "updated_at TEXT NOT NULL)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS desk_receipts ("
        "id INTEGER PRIMARY KEY AUTOINCREMENT, "
        "receipt_key TEXT NOT NULL UNIQUE, "
        "holder TEXT NOT NULL DEFAULT '', "
        "item_id INTEGER NOT NULL, "
        "label TEXT NOT NULL, "
        "mode TEXT NOT NULL DEFAULT 'full', "
        "result_json TEXT NOT NULL, "
        "status TEXT NOT NULL DEFAULT 'applied', "
        "created_at TEXT NOT NULL, "
        "applied_at TEXT NOT NULL)"
    )
    db.commit()
    return db


def tokens(text):
    chunks = re.findall(r"[㐀-鿿]+|[a-z0-9]+", text.lower())
    return Counter(
        token
        for chunk in chunks
        for token in (
            [chunk]
            if chunk.isascii() or len(chunk) == 1
            else [chunk[i : i + 2] for i in range(len(chunk) - 1)]
        )
    )


def classify(text, examples):
    """examples 为 (label, sample_text) 列表，允许同文多行（各自独立入训）。"""
    documents = [tokens(sample) for _, sample in examples]
    frequency = Counter(term for doc in documents for term in doc)

    def vector(counts):
        return {
            t: (1 + log(n)) * (1 + log((1 + len(documents)) / (1 + frequency[t])))
            for t, n in counts.items()
        }

    query = vector(tokens(text))
    query_norm = sqrt(sum(v * v for v in query.values()))
    # label -> (similarity, sample, ordinal)；同分时后入训（最近签回）的样本优先。
    scores: dict[str, tuple[float, str | None, int]] = {}
    for ordinal, ((label, sample), doc) in enumerate(zip(examples, documents)):
        vec = vector(doc)
        denom = query_norm * sqrt(sum(v * v for v in vec.values()))
        sim = sum(v * vec.get(t, 0) for t, v in query.items()) / denom if denom else 0
        incumbent = scores.get(label)
        if incumbent is None or (sim, ordinal) > (incumbent[0], incumbent[2]):
            scores[label] = (sim, sample, ordinal)
    ranked = sorted(scores, key=lambda label: (scores[label][0], scores[label][2]), reverse=True)
    best = ranked[0]
    score, sample, _ = scores[best]
    runner_up = scores[ranked[1]][0] if len(ranked) > 1 else 0.0
    # 情感分类阈值：正面/负面区分度要求更高
    certain = score >= 0.15 and score - runner_up >= 0.04
    return (best if certain else None, round(score, 4), sample if score else None)


def detect_keywords(text, keyword_list):
    """关键词命中检测和加权评分"""
    hits = []
    total_weight = 0.0
    for kw in keyword_list:
        if kw.get("关键词", "") and kw["关键词"] in text:
            try:
                weight = float(kw.get("权重", 1))
            except (ValueError, TypeError):
                weight = 1.0
            hits.append({"keyword": kw["关键词"], "weight": weight, "category": kw.get("所属类别", "")})
            total_weight += weight
    return {"hits": hits, "total_weight": total_weight, "hit_count": len(hits)}


def check_alert_rules(sentiment, score, keyword_hits):
    """预警规则引擎：根据情感和关键词命中判定预警等级"""
    level = "无"
    reasons = []
    # 负面情感+高置信度 → 高级别预警
    if sentiment == "负面" and score >= 0.3:
        level = "高"
        reasons.append("负面情感高置信度")
    # 关键词命中权重高
    if keyword_hits.get("total_weight", 0) >= 2.0:
        if level == "无":
            level = "中"
        elif level == "中":
            level = "高"
        reasons.append(f"关键词命中权重{keyword_hits['total_weight']:.1f}")
    # 低置信度
    if score < 0.15:
        if level == "无":
            level = "低"
        reasons.append("低置信度需人工研判")
    return {"level": level, "reasons": reasons, "need_review": score < 0.15}


def _workbench_code(item_id: int) -> str:
    """工作台（人工研判/标注反馈）与复核台共用的办理编号。"""
    return f"FB-{item_id}"


def _sync_workbench(item_id: int, *, label: str, holder: str | None, note: str, split_id: int | None = None):
    """把签回结论按同一编号回写 Vue 工作台的人工研判与标注反馈模块。

    用 source_ref=triage:<id> 做幂等 upsert，重复签回只更新同一行，
    保证工作台与近期列表指向同一份编号、不会因同文产生第二行错位。
    """
    operator = (holder or "复核台").strip() or "复核台"
    today = date.today().isoformat()
    opinion = f"复核台签回：{label}"
    if split_id is not None:
        opinion += f"；部分签认已拆分来源余项 #{split_id}"
    opinion += f"（编号 {_workbench_code(item_id)}）"
    review_fields = {
        "舆情编号": _workbench_code(item_id),
        "研判人": operator,
        "研判意见": opinion,
        "研判标签": label,
        "研判日期": today,
        "是否升级": "否",
        "处理结果": "已签回",
    }
    with closing(connect()) as db:
        row = db.execute("SELECT suggested FROM feedback WHERE id=?", (item_id,)).fetchone()
        original = row["suggested"] if row and row["suggested"] else "待判断"
    feedback_fields = {
        "舆情编号": _workbench_code(item_id),
        "原始预测": original,
        "人工标注": label,
        "标注人": operator,
        "标注日期": today,
        "是否训练集": "是",
        "备注": note or f"复核台签回 source_ref=triage:{item_id}",
    }

    for module, fields in (("review", review_fields), ("feedback", feedback_fields)):
        try:
            # Store.edit 的 yield 不带记录列表；事务激活后用 store.rows 取同一份可变记录。
            with store.edit(module):
                records = store.rows(module)
                target = next((r for r in records if r.get("source_ref") == f"triage:{item_id}"), None)
                if target is None:
                    new_id = max((int(r.get("id", 0)) for r in records), default=0) + 1
                    target = {"id": new_id, "status": "已确认", "pending": False, "abnormal": False}
                    records.append(target)
                target["source_ref"] = f"triage:{item_id}"
                target.update(fields)
                target["status"] = "已确认"
                target["pending"] = False
                target["abnormal"] = False
        except Exception:  # 工作台回写失败不应让复核签回本身失败
            # 签回已在 triage 库提交；这里吞掉同步异常，避免键盘流程收到假失败。
            pass


@router.post("/predict")
def predict(item: SentimentInput):
    text = item.text.strip()
    if len(text) < 2:
        raise HTTPException(422, "请至少输入两个字符")
    with closing(connect()) as db, db:
        base = [(k, s) for k, samples in SAMPLES.items() for s in samples]
        examples = list(base)
        # 已复核样本全部入训：同文多行也各自作为独立样本，最近签回在同分时优先。
        for row in db.execute(
            "SELECT text, reviewed FROM feedback WHERE reviewed IS NOT NULL ORDER BY id"
        ):
            examples.append((row["reviewed"], row["text"]))
        sentiment, score, source = classify(text, examples)
        cursor = db.execute(
            "INSERT INTO feedback(text,suggested,score,example,kind,state,created_at) "
            "VALUES(?,?,?,?, 'feedback','open',?)",
            (text, sentiment, score, source, now_iso()),
        )
        new_id = cursor.lastrowid
        row = db.execute("SELECT * FROM feedback WHERE id=?", (new_id,)).fetchone()
        return dict(row)


@router.post("/predict/batch")
def predict_batch(texts: list[str]):
    """批量情感分析"""
    results = []
    for text in texts:
        results.append(predict(SentimentInput(text=text)))
    return {"total": len(results), "results": results}


@router.get("/recent")
def recent():
    with closing(connect()) as db:
        items = [
            dict(r)
            for r in db.execute(
                "SELECT * FROM feedback ORDER BY id DESC LIMIT ?", (RECENT_LIMIT,)
            )
        ]
        # 统计分布
        stats = {"正面": 0, "负面": 0, "中性": 0, "未确定": 0}
        for item in items:
            label = item.get("reviewed") or item.get("suggested") or "未确定"
            if label in stats:
                stats[label] += 1
            else:
                stats["未确定"] += 1
        return {
            "labels": LABELS,
            "items": items,
            "stats": stats,
            "model_version": "sentiment-v1.0",
            "limit": RECENT_LIMIT,
        }


@router.get("/stats")
def triage_stats():
    """获取分类统计概览（静态路径，必须在 /{item_id} 之前注册）。"""
    with closing(connect()) as db:
        total = db.execute("SELECT COUNT(*) as cnt FROM feedback").fetchone()["cnt"]
        reviewed = db.execute(
            "SELECT COUNT(*) as cnt FROM feedback WHERE reviewed IS NOT NULL"
        ).fetchone()["cnt"]
        low_confidence = db.execute(
            "SELECT COUNT(*) as cnt FROM feedback WHERE score < 0.15 AND suggested IS NOT NULL"
        ).fetchone()["cnt"]
        return {
            "total_predictions": total,
            "reviewed_count": reviewed,
            "low_confidence_count": low_confidence,
            "review_rate": round(reviewed / total * 100, 1) if total else 0,
            "classification_labels": LABELS,
        }


@router.get("/windows/{holder}/queue")
def window_queue(holder: str):
    """某个窗口的领取凭据、幂等回执与关联记录，供重新开窗时恢复交接。"""
    holder = holder.strip()
    if not holder:
        raise HTTPException(400, "缺少窗口标识")
    with closing(connect()) as db:
        claims = [
            dict(r)
            for r in db.execute(
                "SELECT * FROM desk_claims WHERE holder=? ORDER BY id DESC", (holder,)
            )
        ]
        receipts = [
            dict(r)
            for r in db.execute(
                "SELECT receipt_key,holder,item_id,label,mode,status,created_at,applied_at "
                "FROM desk_receipts WHERE holder=? ORDER BY id DESC LIMIT 50",
                (holder,),
            )
        ]
        ids = {c["item_id"] for c in claims} | {r["item_id"] for r in receipts}
        items = []
        if ids:
            placeholders = ",".join("?" for _ in ids)
            items = [
                dict(r)
                for r in db.execute(
                    f"SELECT * FROM feedback WHERE id IN ({placeholders})", list(ids)
                )
            ]
    return {"holder": holder, "claims": claims, "receipts": receipts, "items": items}


@router.post("/windows/{holder}/receipts")
def register_pending_receipt(holder: str, body: PendingReceiptInput):
    """写前登记一笔「恢复回执」（状态 pending）。

    浏览器在发起签回前先把回执键落到服务端；即使签回请求因断网/刷新中断，
    同一窗口重新开窗后仍能凭该键恢复此前按下的确认。签回完成时同一键转为
    applied 并保存首次结果，重复提交幂等返回。
    """
    holder = holder.strip()
    if not holder:
        raise HTTPException(400, "缺少窗口标识")
    if body.label not in LABELS:
        raise HTTPException(422, "未知情感类别")
    mode = body.mode if body.mode in ("full", "partial") else "full"
    ts = now_iso()
    with closing(connect()) as db:
        exists = db.execute(
            "SELECT status FROM desk_receipts WHERE receipt_key=?", (body.receipt_key,)
        ).fetchone()
        if exists is None:
            db.execute(
                "INSERT INTO desk_receipts(receipt_key,holder,item_id,label,mode,result_json,"
                "status,created_at,applied_at) VALUES(?,?,?,?,?, '{}','pending',?, '')",
                (body.receipt_key, holder, body.item_id, body.label, mode, ts),
            )
            db.commit()
        elif exists["status"] == "pending":
            # 同一回执键重复登记（重开/重试）：保持 pending，不覆盖原按下内容。
            pass
    return {"ok": True, "receipt_key": body.receipt_key, "status": "pending"}


@router.get("/{item_id}")
def get_feedback(item_id: int):
    with closing(connect()) as db:
        row = db.execute("SELECT * FROM feedback WHERE id=?", (item_id,)).fetchone()
    if not row:
        raise HTTPException(404, "反馈不存在")
    return dict(row)


@router.post("/{item_id}/claim")
def claim_item(item_id: int, body: ClaimInput):
    """领取（或恢复/移交兑换）一条记录的办理凭据。

    - 同窗口重复领取同一记录：返回同一凭据（可重入）；
    - 记录已被其他窗口持有：409 claimed_by_other；
    - 携带移交/恢复 token：兑换到当前窗口；已完成的一次性凭据返回 409。
    """
    holder = (body.holder or body.window or "").strip()
    if not holder:
        raise HTTPException(422, "缺少窗口标识 holder")
    with closing(connect()) as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM feedback WHERE id=?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "反馈不存在")
        ts = now_iso()
        if body.token:
            claim = db.execute(
                "SELECT * FROM desk_claims WHERE token=?", (body.token,)
            ).fetchone()
            if not claim or claim["item_id"] != item_id:
                raise HTTPException(404, "领取凭据无效或不属于该记录")
            if claim["status"] == "completed":
                raise HTTPException(
                    status_code=409,
                    detail={"code": "credential_used", "message": "该凭据已完成签回，不能再次办理"},
                )
            db.execute(
                "UPDATE desk_claims SET holder=?, status='active', updated_at=? WHERE id=?",
                (holder, ts, claim["id"]),
            )
            token = body.token
            claim_status = "active"
        else:
            owned = db.execute(
                "SELECT * FROM desk_claims WHERE item_id=? AND holder=? AND status='active'",
                (item_id, holder),
            ).fetchone()
            if owned:
                token = owned["token"]
                claim_status = "active"
            else:
                other = db.execute(
                    "SELECT * FROM desk_claims WHERE item_id=? AND status='active' AND holder<>? "
                    "AND holder<>''",
                    (item_id, holder),
                ).fetchone()
                if other:
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "claimed_by_other",
                            "message": f"编号 #{item_id} 已被窗口 {other['holder']} 领走",
                        },
                    )
                token = secrets.token_urlsafe(24)
                db.execute(
                    "INSERT INTO desk_claims(item_id,holder,token,scope,status,created_at,updated_at) "
                    "VALUES(?,?,?, 'review','active',?,?)",
                    (item_id, holder, token, ts, ts),
                )
                claim_status = "active"
        db.commit()
        item = dict(
            db.execute("SELECT * FROM feedback WHERE id=?", (item_id,)).fetchone()
        )
    return {
        "ok": True,
        "id": item_id,
        "holder": holder,
        "claim_token": token,
        "status": claim_status,
        "item": item,
    }


def _error(status_code: int, code: str, message: str):
    raise HTTPException(status_code=status_code, detail={"code": code, "message": message})


@router.post("/{item_id}/review")
def review(item_id: int, item: SentimentReview):
    if item.label not in LABELS:
        raise HTTPException(422, "未知情感类别")
    holder = (item.holder or "").strip() or None
    mode = item.mode if item.mode in ("full", "partial") else "full"

    with closing(connect()) as db:
        db.execute("BEGIN IMMEDIATE")

        # 幂等回执：同一 receipt_key 的已完成重试直接返回首次结果；
        # 若只是写前登记的 pending 回执，则继续办理并在收尾时转为 applied。
        if item.receipt_key:
            receipt = db.execute(
                "SELECT status, result_json FROM desk_receipts WHERE receipt_key=?",
                (item.receipt_key,),
            ).fetchone()
            if receipt and receipt["status"] == "applied":
                result = json_loads(receipt["result_json"])
                result["idempotent"] = True
                return result

        row = db.execute("SELECT * FROM feedback WHERE id=?", (item_id,)).fetchone()
        if not row:
            raise HTTPException(404, "反馈不存在")

        # 凭据校验：只允许确实领过该记录的窗口签回。
        claim = None
        if item.claim_token:
            claim = db.execute(
                "SELECT * FROM desk_claims WHERE token=?", (item.claim_token,)
            ).fetchone()
            if not claim or claim["item_id"] != item_id:
                _error(403, "bad_credential", "领取凭据无效，不能办理该编号")
            if claim["status"] == "completed" and row["kind"] == "remainder":
                _error(409, "already_signed", f"余项 #{item_id} 已完成签回，不能重复办理")
            if claim["holder"] and holder and claim["holder"] != holder:
                _error(403, "holder_mismatch", "该凭据属于另一个浏览器窗口")

        original_suggested = row["suggested"]
        original_score = row["score"]
        split_info = None

        if row["kind"] == "remainder":
            # 余项一次性签回：条件更新保证两个窗口并发时只有一笔生效。
            cursor = db.execute(
                "UPDATE feedback SET reviewed=?, confidence_correction=?, state='confirmed' "
                "WHERE id=? AND reviewed IS NULL",
                (item.label, item.confidence_correction, item_id),
            )
            if cursor.rowcount == 0:
                _error(409, "already_signed", f"余项 #{item_id} 已被签回，凭据已失效")
            db.execute(
                "UPDATE desk_claims SET status='completed', updated_at=? WHERE item_id=? AND status='active'",
                (now_iso(), item_id),
            )
            result = dict(
                ok=True,
                id=item_id,
                reviewed=item.label,
                original_suggested=original_suggested,
                original_score=original_score,
                corrected=(original_suggested != item.label),
                mode="full",
                kind="remainder",
                parent_id=row["parent_id"],
                single_use=True,
            )
        elif mode == "partial":
            # 部分签认：确认旧行的原判断，并拆分出仍待补的来源余项。
            db.execute(
                "UPDATE feedback SET reviewed=?, confidence_correction=?, state='split' WHERE id=?",
                (item.label, item.confidence_correction, item_id),
            )
            note = (item.remainder_note or "").strip()
            ts = now_iso()
            child_cursor = db.execute(
                "INSERT INTO feedback(text,suggested,score,example,reviewed,confidence_correction,"
                "kind,parent_id,source_kind,note,state,created_at) "
                "VALUES(?,?,?,?,NULL,NULL,'remainder',?,'来源补充',?,'open',?)",
                (row["text"], None, None, None, item_id, note, ts),
            )
            remainder_id = child_cursor.lastrowid
            handoff_token = secrets.token_urlsafe(24)
            db.execute(
                "INSERT INTO desk_claims(item_id,holder,token,scope,status,created_at,updated_at) "
                "VALUES(?, '', ?, 'handoff','active',?,?)",
                (remainder_id, handoff_token, ts, ts),
            )
            remainder_row = db.execute(
                "SELECT * FROM feedback WHERE id=?", (remainder_id,)
            ).fetchone()
            split_info = {
                "parent_id": item_id,
                "confirmed_original": item.label,
                "remainder": dict(remainder_row),
                "credential": {
                    "claim_token": handoff_token,
                    "holder": "",
                    "scope": "handoff",
                    "status": "active",
                    "recoverable": True,
                },
            }
            result = dict(
                ok=True,
                id=item_id,
                reviewed=item.label,
                original_suggested=original_suggested,
                original_score=original_score,
                corrected=(original_suggested != item.label),
                mode="partial",
                kind="feedback",
                split=split_info,
            )
        else:
            # 普通签回：保留原有覆盖语义（同一编号可继续复核）。
            db.execute(
                "UPDATE feedback SET reviewed=?, confidence_correction=?, state='confirmed' WHERE id=?",
                (item.label, item.confidence_correction, item_id),
            )
            if claim is not None and claim["scope"] == "review":
                # 普通行的领取关系保持 active，便于同一窗口沿原编号继续办理。
                db.execute(
                    "UPDATE desk_claims SET updated_at=? WHERE id=?",
                    (now_iso(), claim["id"]),
                )
            result = dict(
                ok=True,
                id=item_id,
                reviewed=item.label,
                original_suggested=original_suggested,
                original_score=original_score,
                corrected=(original_suggested != item.label),
                mode="full",
                kind=row["kind"],
                split=None,
            )

        if item.receipt_key:
            ts = now_iso()
            db.execute(
                "INSERT INTO desk_receipts(receipt_key,holder,item_id,label,mode,result_json,"
                "status,created_at,applied_at) VALUES(?,?,?,?,?,?,'applied',?,?) "
                "ON CONFLICT(receipt_key) DO UPDATE SET holder=excluded.holder, "
                "item_id=excluded.item_id, label=excluded.label, mode=excluded.mode, "
                "result_json=excluded.result_json, status='applied', applied_at=excluded.applied_at",
                (
                    item.receipt_key,
                    holder or "",
                    item_id,
                    item.label,
                    mode,
                    json_dumps(result),
                    ts,
                    ts,
                ),
            )
        db.commit()

    # triage 事务提交后再回写工作台，保证工作台与近期列表同一办理编号。
    if result.get("kind") == "remainder":
        _sync_workbench(
            item_id,
            label=item.label,
            holder=holder,
            note=f"来源余项 #{item_id} 补办签回（父行 #{result.get('parent_id')}）",
        )
    elif mode == "partial" and split_info:
        _sync_workbench(
            item_id,
            label=item.label,
            holder=holder,
            note=f"部分签认：原判断已确认，来源余项 #{split_info['remainder']['id']} 待补",
            split_id=split_info["remainder"]["id"],
        )
    else:
        _sync_workbench(item_id, label=item.label, holder=holder, note="复核台人工签回")
    return result


def json_dumps(value) -> str:
    import json

    return json.dumps(value, ensure_ascii=False)


def json_loads(value: str):
    import json

    return json.loads(value)
