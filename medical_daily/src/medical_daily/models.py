from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class MedicalCandidate(BaseModel):
    id: str
    kind: Literal["paper", "news"] = "paper"
    source_name: str
    journal: str = ""
    tier: int = 2
    article_type_zh: str = "原创研究"
    title: str
    url: str
    doi: str | None = None
    pmid: str | None = None
    abstract: str = ""
    authors: list[str] = Field(default_factory=list)
    published_at: datetime | None = None
    published_date: str = ""
    priority: float = 0.0


class SummarizedMedicalItem(BaseModel):
    id: str
    kind: Literal["paper", "news"] = "paper"
    title_zh: str
    url: str
    source_name: str
    journal: str = ""
    article_type_zh: str = "原创研究"
    published_date: str = ""
    summary_zh: str
    why_zh: str


class MedicalCollectionResult(BaseModel):
    date: str
    papers: list[MedicalCandidate] = Field(default_factory=list)
    news: list[MedicalCandidate] = Field(default_factory=list)
    failed_sources: list[str] = Field(default_factory=list)


class MedicalReportData(BaseModel):
    date: str
    items: list[SummarizedMedicalItem] = Field(default_factory=list)
    failed_sources: list[str] = Field(default_factory=list)
    dropped_count: int = 0

    @property
    def paper_count(self) -> int:
        return sum(1 for x in self.items if x.kind == "paper")

    @property
    def news_count(self) -> int:
        return sum(1 for x in self.items if x.kind == "news")
