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

export const KNOWLEDGE_SERVICE = 'hermodKnowledge'
