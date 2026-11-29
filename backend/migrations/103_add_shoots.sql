-- 103: Shoot scheduling for the Client Calendar.
--
-- A shoot is a dated session for one client with a comment. Reels are not
-- picked up front: when the shoot is marked done, the user ticks which of
-- the client's CONTENT APPROVED reels were completed. Those reels move to
-- SHOOT DONE (same as advancing them on their timeline) and point back to
-- the shoot through content_items.shoot_id.

CREATE TABLE IF NOT EXISTS public.shoots (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  shoot_datetime timestamptz NOT NULL,
  comment text,
  status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'DONE', 'CANCELLED')),
  -- [{ type: 'SCHEDULED'|'MOVED'|'EDITED'|'DONE'|'REELS_UPDATED'|'CANCELLED', at, by, by_name, from?, to?, note? }]
  history jsonb NOT NULL DEFAULT '[]'::jsonb,
  done_at timestamptz,
  done_by uuid REFERENCES public.users(user_id) ON DELETE SET NULL,
  done_comment text,
  created_by uuid REFERENCES public.users(user_id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shoots_pkey PRIMARY KEY (id)
);

CREATE INDEX IF NOT EXISTS idx_shoots_client_datetime ON public.shoots (client_id, shoot_datetime);

ALTER TABLE public.content_items
  ADD COLUMN IF NOT EXISTS shoot_id uuid REFERENCES public.shoots(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_content_items_shoot_id ON public.content_items (shoot_id);

-- Keep the shoot link consistent with the reel's timeline: whenever a reel is
-- moved back before SHOOT DONE (Undo Last Step, a manager resetting the
-- status, removing it from a shoot), it is no longer "shot" in that shoot.
CREATE OR REPLACE FUNCTION public.content_items_clear_shoot_link()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.shoot_id IS NOT NULL
     AND NEW.status IN ('PENDING', 'CONTENT IN PROGRESS', 'CONTENT READY', 'WAITING FOR APPROVAL', 'CONTENT APPROVED') THEN
    NEW.shoot_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_content_items_clear_shoot_link ON public.content_items;
CREATE TRIGGER trg_content_items_clear_shoot_link
  BEFORE UPDATE OF status, shoot_id ON public.content_items
  FOR EACH ROW EXECUTE FUNCTION public.content_items_clear_shoot_link();

-- Same access model as the other operational tables (see 100).
ALTER TABLE public.shoots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS shoots_authenticated_all ON public.shoots;
CREATE POLICY shoots_authenticated_all ON public.shoots
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

NOTIFY pgrst, 'reload schema';
