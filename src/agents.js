// The crew. Each agent is a role the runner plays; the router decides who gets a task.
// Swap these for your own. Ids must be lowercase letters, digits or dashes.
export const AGENTS = [
  { id: "router", name: "Router", role: "Reads every incoming task and hands it to the best specialist" },
  { id: "researcher", name: "Researcher", role: "Finds facts, reads sources, and summarises them with links" },
  { id: "builder", name: "Builder", role: "Writes and changes code, then runs the tests" },
  { id: "writer", name: "Writer", role: "Drafts emails, posts and docs for a person to approve" },
  { id: "reviewer", name: "Reviewer", role: "Checks another agent's work before it reaches a person" },
];
