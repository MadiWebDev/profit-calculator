import mongoose, { Schema, Document, model, models } from "mongoose";

/**
 * ProductEvent — first-party activation funnel events that cannot be
 * derived from existing timestamps.
 *
 * Only the FIRST occurrence per team is stored (unique teamId+type,
 * upsert with $setOnInsert): the funnel needs "when did this team
 * first do X", not a click stream. No PII beyond the team/user ids
 * already stored everywhere else, no third-party tracker.
 *
 * Derivable stages are NOT stored here: signup = User.createdAt,
 * store_connected = first Store.createdAt, paid = first
 * Subscription.createdAt, cogs_entered = first CogsRule / this
 * model's cogs_saved / product cost timestamps.
 */
export type ProductEventType = "first_profit_viewed" | "cogs_saved";

export interface IProductEvent extends Document {
  _id: mongoose.Types.ObjectId;
  teamId: mongoose.Types.ObjectId;
  userId?: mongoose.Types.ObjectId;
  type: ProductEventType;
  createdAt: Date;
  updatedAt: Date;
}

const ProductEventSchema = new Schema<IProductEvent>(
  {
    teamId: { type: Schema.Types.ObjectId, ref: "Team", required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    type: {
      type: String,
      enum: ["first_profit_viewed", "cogs_saved"],
      required: true,
    },
  },
  { timestamps: true },
);

ProductEventSchema.index({ teamId: 1, type: 1 }, { unique: true });
ProductEventSchema.index({ type: 1, createdAt: 1 });

export default models.ProductEvent ||
  model<IProductEvent>("ProductEvent", ProductEventSchema);
