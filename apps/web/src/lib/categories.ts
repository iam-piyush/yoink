import {
  Archive,
  FileText,
  Film,
  Image,
  Music,
  Package,
  Folder,
  type LucideIcon,
} from "lucide-react";
import type { CategoryStatDTO, DownloadCategory } from "@/types/contracts";

export interface CategoryMeta {
  id: DownloadCategory;
  label: string;
  description: string;
  icon: LucideIcon;
  color: string;
}

export const CATEGORIES: CategoryMeta[] = [
  {
    id: "documents",
    label: "Documents",
    description: "PDFs, spreadsheets, slides, text & books",
    icon: FileText,
    color: "#3B82F6",
  },
  {
    id: "videos",
    label: "Videos",
    description: "MP4, MKV, WebM, MOV media files",
    icon: Film,
    color: "#0EA5E9",
  },
  {
    id: "music",
    label: "Music",
    description: "MP3, FLAC, WAV, AAC audio tracks",
    icon: Music,
    color: "#10B981",
  },
  {
    id: "archives",
    label: "Archives",
    description: "ZIP, TAR, GZ, 7Z, RAR bundles",
    icon: Archive,
    color: "#F59E0B",
  },
  {
    id: "software",
    label: "Software",
    description: "Installers, ISOs, binaries & packages",
    icon: Package,
    color: "#6366F1",
  },
  {
    id: "images",
    label: "Images",
    description: "PNG, JPG, WebP, SVG, TIFF assets",
    icon: Image,
    color: "#EC4899",
  },
  {
    id: "other",
    label: "Other",
    description: "Uncategorized or custom binary files",
    icon: Folder,
    color: "#6B7280",
  },
];

export const CATEGORY_MAP: Record<DownloadCategory, CategoryMeta> = CATEGORIES.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<DownloadCategory, CategoryMeta>
);

export function getCategoryMeta(category: string): CategoryMeta {
  return CATEGORY_MAP[category as DownloadCategory] ?? CATEGORY_MAP.other;
}

export interface NormalizedCategoryStat {
  category: DownloadCategory;
  label: string;
  count: number;
  total_bytes: number;
  color: string;
}

export function normalizeCategoryStats(
  categories: CategoryStatDTO[] | undefined | null
): NormalizedCategoryStat[] {
  const byKey = new Map<string, CategoryStatDTO>();
  if (Array.isArray(categories)) {
    for (const entry of categories) {
      byKey.set(entry.category, entry);
    }
  }

  return CATEGORIES.map((cat) => {
    const stat = byKey.get(cat.id);
    return {
      category: cat.id,
      label: cat.label,
      count: stat?.count ?? 0,
      total_bytes: stat?.total_bytes ?? 0,
      color: cat.color,
    };
  });
}
