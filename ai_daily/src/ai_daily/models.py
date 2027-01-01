from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class RawCandidate(BaseModel):
    id: str
    kind: Literal["frontier", "paper", "github"] = "frontier"
    source_id: str
    source_name: str
    source_kind: str = "media"
    lang: str = "en"
    title: str
    url: str
    discussion_url: str | None = None
    summary: str = ""
    authors: list[str] = Field(default_factory=list)
    published_at: datetime | None = None
    heat: float = 0.0
    comments: int = 0
    hf_upvotes: int = 0
    stars: int = 0
    language: str | None = None
    full_name: str | None = None
    source_type: str = "rss"
    score: float = 0.0


class VulnCandidate(BaseModel):
    id: str
    source: str
    cve_id: str | None = None
    ghsa_id: str | None = None
    title: str
    url: str
    summary: str = ""
    severity: str = "unknown"
    cvss_score: float | None = None
    known_exploited: bool | None = None
    affected: list[str] = Field(default_factory=list)
    remediation: str = ""
    published_at: datetime | None = None
    is_ai_related: bool = False
    priority_score: float = 0.0


class SummarizedItem(BaseModel):
    id: str
    title_zh: str
    summary_zh: str
    url: str
    source_name: str = ""
    kind: Literal["frontier", "paper"] = "frontier"


class SummarizedGithubItem(BaseModel):
    id: str
    full_name: str
    url: str
    stars: int = 0
    language: str | None = None
    summary_zh: str


class SummarizedVuln(BaseModel):
    id: str
    cve_id: str | None = None
    ghsa_id: str | None = None
    title_zh: str
    url: str
    what_zh: str
    affected_zh: str
    severity_zh: str
    exploited_zh: str
    remediation_zh: str


class CollectionResult(BaseModel):
    date: str
    frontier: list[RawCandidate] = Field(default_factory=list)
    papers: list[RawCandidate] = Field(default_factory=list)
    github_items: list[RawCandidate] = Field(default_factory=list)
    vulns: list[VulnCandidate] = Field(default_factory=list)
    failed_sources: list[str] = Field(default_factory=list)


class DailyReportData(BaseModel):
    date: str
    frontier: list[SummarizedItem] = Field(default_factory=list)
    papers: list[SummarizedItem] = Field(default_factory=list)
    github_items: list[SummarizedGithubItem] = Field(default_factory=list)
    vulns: list[SummarizedVuln] = Field(default_factory=list)
    failed_sources: list[str] = Field(default_factory=list)
    dropped_count: int = 0

    @property
    def total_main(self) -> int:
        return len(self.frontier) + len(self.papers) + (1 if self.github_items else 0)

    @property
    def total_items(self) -> int:
        return self.total_main + len(self.vulns)
