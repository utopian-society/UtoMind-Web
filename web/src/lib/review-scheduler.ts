export type ReviewRating = 'again' | 'hard' | 'good' | 'easy';
export type ReviewMemory = Readonly<{ stability: number; difficulty: number; stabilityFast: number }>;
export type ReviewResult = Readonly<{ dueAt: number; memory: ReviewMemory }>;
type ReviewInput = Readonly<{
  rating: ReviewRating;
  reviewedAt: number;
  lastReviewedAt: number | null;
  memory: ReviewMemory | null;
}>;

export async function schedule(input: ReviewInput): Promise<ReviewResult> {
  const { default: init, schedule_review } = await import('../generated/review-scheduler/review_scheduler.js');
  await init();
  return schedule_review(input);
}
