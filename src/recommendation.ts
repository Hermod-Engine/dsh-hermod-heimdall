export type RecommendationConfidence = 'low' | 'medium' | 'high'

export interface RecommendationOptionRef {
  id: string
  label: string
}

/** Plain-JSON request; Mimir does not import Heimdall types and vice versa. */
export interface RecommendationRequest {
  stage: string
  field: string
  evidence?: string
  options: RecommendationOptionRef[]
}

export interface RecommendationResult {
  recommendedOptionId: string
  confidence: RecommendationConfidence
  /** Only curated S/A knowledge may recommend. */
  tier: 'S' | 'A'
  basis: string[]
  libraryVersion: string
}

/** Structural shape of the Cordis service registered by dsh-hermod-mimir. */
export interface KnowledgeService {
  recommend(request: RecommendationRequest): Promise<RecommendationResult | undefined>
}

/** Optional Mimir surface used by the diagnostics bundle (M21-E). */
export interface RecommendationStatsService {
  recommendationStats(options?: { now?: string; staleDays?: number }): unknown
}

export const KNOWLEDGE_SERVICE = 'hermodKnowledge'
