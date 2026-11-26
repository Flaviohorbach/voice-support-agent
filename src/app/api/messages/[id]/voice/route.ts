import { getRepo } from "@/lib/runtime";

/**
 * The spoken answer, for the panel's player. Only the synthetic reply is
 * served: the customer's own recording is never kept after transcription.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const audio = await (await getRepo()).audio(id, "reply");
  if (!audio) return new Response("not found", { status: 404 });
  return new Response(Buffer.from(audio.bytes), { headers: { "content-type": audio.mime, "cache-control": "private, max-age=3600" } });
}
