import { body, withSession } from "@/lib/api";
import { getOrder, setJobType } from "@/lib/repo";
import type { JobType } from "@/lib/classifier";

type Ctx = { params: Promise<{ id: string }> };

export const POST = withSession<Ctx>(async (s, req, { params }) => {
  const { id } = await params;
  const b = await body<{ jobType: JobType }>(req);
  await setJobType(s, id, b.jobType);
  return { order: await getOrder(s, id) };
});
