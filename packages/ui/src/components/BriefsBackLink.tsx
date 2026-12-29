import type { ReactNode } from "react";
import { Link } from "react-router";

export function BriefsBackLink(): ReactNode {
  return (
    <Link to="/briefs" className="text-sm">
      ← Briefs
    </Link>
  );
}
