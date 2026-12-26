/**
 * Yoink Motion System — crisp, compositor-only (transform, opacity).
 * Zero layout jitter, zero bounce, exits faster than entrances.
 */

import type { Transition, Variants } from "framer-motion";

export const EASE_OUT_EXPO = [0.22, 1, 0.36, 1] as const;

export const TRANSITION_MICRO: Transition = {
  duration: 0.14,
  ease: EASE_OUT_EXPO,
};

export const TRANSITION_STANDARD: Transition = {
  duration: 0.2,
  ease: EASE_OUT_EXPO,
};

export const SPRING_INDICATOR: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 40,
  mass: 0.65,
};

export const MODAL_BACKDROP_VARIANTS: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { duration: 0.15, ease: "easeOut" } },
  exit: { opacity: 0, transition: { duration: 0.11, ease: "easeIn" } },
};

export const MODAL_PANEL_VARIANTS: Variants = {
  hidden: { opacity: 0, scale: 0.975, y: 6 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { duration: 0.18, ease: EASE_OUT_EXPO },
  },
  exit: {
    opacity: 0,
    scale: 0.985,
    y: 4,
    transition: { duration: 0.12, ease: "easeIn" },
  },
};

export const PAGE_ENTER_VARIANTS: Variants = {
  hidden: { opacity: 0, y: 4 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.18, ease: EASE_OUT_EXPO },
  },
};

export const STAGGER_CONTAINER: Variants = {
  hidden: {},
  visible: {
    transition: {
      staggerChildren: 0.03,
      delayChildren: 0.01,
    },
  },
};

export const STAGGER_ITEM: Variants = {
  hidden: { opacity: 0, y: 4 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: 0.18, ease: EASE_OUT_EXPO },
  },
};
