import type { ComponentType } from "react";
import { ActionsAndStatesPage } from "./ActionsAndStatesPage";
import { FormsAndFeedbackPage } from "./FormsAndFeedbackPage";
import { FoundationsPage } from "./FoundationsPage";
import { MotionPage } from "./MotionPage";
import { OverlaysAndRecipesPage } from "./OverlaysAndRecipesPage";
import { SnapStudioPreviewPage } from "./SnapStudioPreviewPage";

export interface DesignPageProps {
  themeKey: string;
}

export interface DesignPageEntry {
  id: string;
  title: string;
  category: "Foundations" | "Components" | "Pages";
  component: ComponentType<DesignPageProps>;
}

/**
 * Register v1 design system sections and all future page designs here.
 */
export const DESIGN_PAGES: readonly DesignPageEntry[] = [
  {
    id: "foundations",
    title: "Foundations",
    category: "Foundations",
    component: FoundationsPage,
  },
  {
    id: "motion",
    title: "Motion & Feel",
    category: "Foundations",
    component: MotionPage,
  },
  {
    id: "actions",
    title: "Actions & States",
    category: "Components",
    component: ActionsAndStatesPage,
  },
  {
    id: "forms",
    title: "Forms & Feedback",
    category: "Components",
    component: FormsAndFeedbackPage,
  },
  {
    id: "overlays",
    title: "Overlays & Recipes",
    category: "Components",
    component: OverlaysAndRecipesPage,
  },
  {
    id: "snap-studio",
    title: "Snap Studio · Vercel v1",
    category: "Pages",
    component: SnapStudioPreviewPage,
  },
];

export {
  ActionsAndStatesPage,
  FormsAndFeedbackPage,
  FoundationsPage,
  MotionPage,
  OverlaysAndRecipesPage,
  SnapStudioPreviewPage,
};
