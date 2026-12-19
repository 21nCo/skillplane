-- skillplane:roles=combined,regional
ALTER TABLE skill_source_bindings
  ADD CONSTRAINT skill_source_bindings_status_check
  CHECK (status IN ('bound', 'imported', 'pending_review', 'unchanged',
                    'missing', 'conflict', 'invalid', 'disconnected'));
