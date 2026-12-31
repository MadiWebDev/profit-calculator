import mongoose, { Schema, Document, model, models } from "mongoose";
import { REVIEW_PLATFORMS, REVIEW_STATUSES, type ReviewPlatform, type ReviewStatus } from "@/lib/reviews";

/**
 * Product reviews — one per user (unique userId), moderated before they
 * are public. verifiedPaid / verifiedStore / planSnapshot / displayName
 * are snapshots taken at submit/edit time, so a later plan or profile
 * change never rewrites what was true when the review was written.
 * rejectionReason is internal moderation data — serializers in
 * src/lib/reviews.ts keep it out of public and author payloads.
 */
export interface IReview extends Document {
  userId: mongoose.Types.ObjectId;
  teamId: mongoose.Types.ObjectId;
  rating: number; // 1–5, integer
  title: string;
  body: string;
  storePlatform: ReviewPlatform;
  status: ReviewStatus;
  helpfulCount: number;
  helpfulBy: mongoose.Types.ObjectId[];
  verifiedPaid: boolean;
  verifiedStore: boolean;
  planSnapshot: string;
  displayName: string;
  moderatedBy?: mongoose.Types.ObjectId;
  moderatedAt?: Date;
  rejectionReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const ReviewSchema = new Schema<IReview>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    teamId: { type: Schema.Types.ObjectId, ref: "Team", required: true, index: true },
    rating: {
      type: Number,
      required: true,
      min: 1,
      max: 5,
      validate: { validator: Number.isInteger, message: "rating must be an integer" },
    },
    title: { type: String, required: true, trim: true, minlength: 3, maxlength: 120 },
    body: { type: String, required: true, trim: true, minlength: 10, maxlength: 2000 },
    storePlatform: { type: String, enum: REVIEW_PLATFORMS, required: true },
    status: { type: String, enum: REVIEW_STATUSES, required: true, default: "pending" },
    helpfulCount: { type: Number, required: true, default: 0, min: 0 },
    helpfulBy: [{ type: Schema.Types.ObjectId, ref: "User" }],
    verifiedPaid: { type: Boolean, required: true, default: false },
    verifiedStore: { type: Boolean, required: true, default: false },
    planSnapshot: { type: String, required: true, default: "free", maxlength: 32 },
    displayName: { type: String, required: true, trim: true, maxlength: 80 },
    moderatedBy: { type: Schema.Types.ObjectId, ref: "User" },
    moderatedAt: Date,
    rejectionReason: { type: String, trim: true, maxlength: 500 },
  },
  { timestamps: true },
);

// Public list sorts (all scoped to status: "approved").
ReviewSchema.index({ status: 1, createdAt: -1 });
ReviewSchema.index({ status: 1, rating: -1 });
ReviewSchema.index({ status: 1, helpfulCount: -1 });

export default models.Review || model<IReview>("Review", ReviewSchema);
