import { Badge } from "@/components/ui/badge";

interface ChecksumBadgeProps {
  checksumVerified: boolean | null;
  expectedSha256: string | null;
  checksumSource?: "user" | "server_header" | string | null;
}

export function ChecksumBadge({
  checksumVerified,
  expectedSha256,
  checksumSource,
}: ChecksumBadgeProps) {
  if (checksumVerified === true) {
    if (checksumSource === "server_header") {
      return (
        <Badge
          variant="neutral"
          title="Matched SHA-256 header returned by server"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-fg-secondary" aria-hidden="true" />
          <span>HEADER MATCH</span>
        </Badge>
      );
    }

    return (
      <Badge variant="emerald" title="Matched expected SHA-256">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
        <span>VERIFIED</span>
      </Badge>
    );
  }

  if (checksumVerified === false) {
    return (
      <Badge variant="rose" title="SHA-256 mismatch">
        <span className="h-1.5 w-1.5 rounded-full bg-rose-500" aria-hidden="true" />
        <span>MISMATCH</span>
      </Badge>
    );
  }

  return (
    <Badge
      variant="outline"
      title={expectedSha256 ? "Awaiting verification" : "No SHA-256 provided"}
    >
      <span>{expectedSha256 ? "PENDING" : "UNVERIFIED"}</span>
    </Badge>
  );
}
