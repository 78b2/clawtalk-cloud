-- Sprint 7 (task 7.2/7.4): the answer goal of a ring group ("80 % answered within N seconds"). Measured per call, so a
-- later change to the goal does not rewrite the past.
ALTER TABLE "ring_groups" ADD COLUMN "sla_seconds" INTEGER NOT NULL DEFAULT 20;
ALTER TABLE "ring_groups" ADD CONSTRAINT "ring_groups_sla_range" CHECK ("sla_seconds" >= 5 AND "sla_seconds" <= 300);
