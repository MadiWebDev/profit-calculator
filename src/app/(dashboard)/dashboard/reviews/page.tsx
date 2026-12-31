import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { ReviewsClient } from "./ReviewsClient";

export default async function DashboardReviewsPage() {
  const session = await auth();
  if (!session?.user) redirect("/auth/login");
  return <ReviewsClient />;
}
